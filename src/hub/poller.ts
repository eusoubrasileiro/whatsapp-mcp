import { createHash } from "node:crypto";
import type { HubInstance } from "./config.ts";
import { FACTS_TIMEOUT_MS, type MediaClient, type MediaFacts } from "./media-client.ts";

/** How often each instance is asked, and how long one question may take. */
export const POLL_INTERVAL_MS = 2000;
export const REQUEST_TIMEOUT_MS = 1000;
/** How often a number is asked for its media facts, and how long a reading is shown. */
const FACTS_INTERVAL_MS = 60_000;
const FACTS_KEPT_MS = 10 * 60_000;

type HubState = "connected" | "waiting_qr" | "starting" | "disconnected" | "down" | "mismatch";

/** Everything the hub knows, and is willing to say, about one number. Nothing else leaves. */
export interface InstanceView {
  label: string;
  description: string | null;
  phone_last4: string | null;
  state: HubState;
  down_for_s: number | null;
  qr_rev: string | null;
  apps_available?: true;
  /** The last media reading, while it is recent enough to show. */
  facts?: MediaFacts;
  /** The number does not have the media route. */
  media_absent?: true;
}

export interface Poller {
  /** Starts one independent polling loop per instance. */
  start(): void;
  stop(): void;
  /** Asks every instance once, concurrently. Resolves when the slowest has answered or timed out. */
  pollOnce(): Promise<void>;
  /** The cached picture, in the order the instances were configured. Never touches the network. */
  views(): InstanceView[];
  /** The QR image currently pending for `label`, or `null`. */
  qrPng(label: string): Buffer | null;
}

export interface PollerOptions {
  instances: HubInstance[];
  /** Epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number;
  intervalMs?: number;
  timeoutMs?: number;
  /** Where the media facts are read from. Without it there are none. */
  media?: Pick<MediaClient, "read"> | null;
}

interface Reading {
  state: Exclude<HubState, "down">;
  description: string | null;
  last4: string | null;
  qr: Buffer | null;
  appsAvailable?: true;
}

interface Entry {
  instance: HubInstance;
  state: HubState;
  description: string | null;
  last4: string | null;
  qr: { png: Buffer; rev: string } | null;
  answered: boolean;
  appsAvailable?: true;
  downSince: number | null;
  factsAskedAt: number | null;
  facts: { reading: MediaFacts; at: number } | null;
  mediaAbsent: boolean;
}

const STATUS_STATES = new Map<string, Exclude<HubState, "down" | "mismatch" | "waiting_qr">>([
  ["connected", "connected"],
  ["disconnected", "disconnected"],
  ["connecting", "starting"],
  ["syncing", "starting"],
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** The last four digits, and only if it really is four digits: never a longer number. */
function asLast4(value: unknown): string | null {
  return typeof value === "string" && /^\d{4}$/.test(value) ? value : null;
}

async function getWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  return fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
}

/** `/health` parses whatever the HTTP status is: a wedged instance answers 503 with valid JSON. */
async function readHealth(baseUrl: string, timeoutMs: number): Promise<Record<string, unknown>> {
  const res = await getWithTimeout(`${baseUrl}/health`, timeoutMs);
  const body: unknown = JSON.parse(await res.text());
  if (!isRecord(body)) throw new Error("health is not an object");
  return body;
}

async function readQr(baseUrl: string, timeoutMs: number): Promise<Buffer | null> {
  try {
    const res = await getWithTimeout(`${baseUrl}/qr.png`, timeoutMs);
    return res.status === 200 ? Buffer.from(await res.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

/** One question to one instance: `null` when it did not give a usable answer. */
async function readInstance(instance: HubInstance, timeoutMs: number): Promise<Reading | null> {
  let health: Record<string, unknown>;
  try {
    health = await readHealth(instance.baseUrl, timeoutMs);
  } catch {
    return null;
  }

  const identity = isRecord(health.instance) ? health.instance : {};
  if (typeof identity.label === "string" && identity.label !== instance.label) {
    return { state: "mismatch", description: null, last4: null, qr: null };
  }

  const description = asString(identity.description);
  const last4 = asLast4(health.phone_last4);
  const appsAvailable = health.apps_available === true ? true : undefined;
  if (health.status === "qr_pending") {
    const qr = await readQr(instance.baseUrl, timeoutMs);
    return { state: qr ? "waiting_qr" : "starting", description, last4, qr, appsAvailable };
  }
  // A Map answers `undefined` for a key that is not in it, whatever the key's type.
  const state = STATUS_STATES.get(health.status as string);
  return state ? { state, description, last4, qr: null, appsAvailable } : null;
}

export function createPoller(options: PollerOptions): Poller {
  const now = options.now ?? (() => Date.now());
  const intervalMs = options.intervalMs ?? POLL_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const startedAt = now();

  const entries: Entry[] = options.instances.map((instance) => ({
    instance,
    state: "starting",
    description: null,
    last4: null,
    qr: null,
    answered: false,
    downSince: null,
    factsAskedAt: null,
    facts: null,
    mediaAbsent: false,
  }));

  async function pollInstance(entry: Entry): Promise<void> {
    const reading = await readInstance(entry.instance, timeoutMs);
    if (reading === null) {
      // Counted from the first failure, or from hub start for an instance never heard from.
      if (entry.downSince === null) entry.downSince = entry.answered ? now() : startedAt;
      entry.state = "down";
      entry.qr = null;
      return;
    }
    entry.answered = true;
    entry.downSince = null;
    entry.state = reading.state;
    entry.description = reading.description;
    entry.last4 = reading.last4;
    entry.appsAvailable = reading.appsAvailable;
    entry.qr = reading.qr
      ? { png: reading.qr, rev: createHash("sha256").update(reading.qr).digest("hex").slice(0, 12) }
      : null;
  }

  /** At most one question a minute, whatever the answer; a failure keeps the last reading. */
  async function readFacts(entry: Entry): Promise<void> {
    const at = now();
    if (!options.media) return;
    if (entry.factsAskedAt !== null && at - entry.factsAskedAt < FACTS_INTERVAL_MS) return;
    entry.factsAskedAt = at;
    const read = await options.media.read(entry.instance.label, FACTS_TIMEOUT_MS);
    if (read.kind === "failed") return;
    entry.mediaAbsent = read.kind === "absent";
    if (read.kind === "absent") {
      entry.facts = null;
      return;
    }
    const { saved, not_saved, transcription } = read.media;
    entry.facts = { reading: { saved, not_saved, transcription }, at: now() };
  }

  function mediaOf(entry: Entry): Pick<InstanceView, "facts" | "media_absent"> {
    if (entry.mediaAbsent) return { media_absent: true };
    const { facts } = entry;
    return facts && now() - facts.at <= FACTS_KEPT_MS ? { facts: facts.reading } : {};
  }

  let running = false;
  const timers = new Set<NodeJS.Timeout>();

  function schedule(entry: Entry, delayMs: number): void {
    const timer = setTimeout(async () => {
      timers.delete(timer);
      void readFacts(entry); // never holds back the state
      await pollInstance(entry);
      if (running) schedule(entry, intervalMs);
    }, delayMs);
    timers.add(timer);
  }

  return {
    start() {
      if (running) return;
      running = true;
      for (const entry of entries) schedule(entry, 0);
    },
    stop() {
      running = false;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
    async pollOnce() {
      await Promise.all(entries.flatMap((entry) => [pollInstance(entry), readFacts(entry)]));
    },
    views() {
      return entries.map((entry) => ({
        label: entry.instance.label,
        description: entry.description,
        phone_last4: entry.last4,
        state: entry.state,
        down_for_s: entry.downSince === null ? null : Math.floor((now() - entry.downSince) / 1000),
        qr_rev: entry.qr?.rev ?? null,
        ...(entry.appsAvailable ? { apps_available: true as const } : {}),
        ...mediaOf(entry),
      }));
    },
    qrPng(label) {
      return entries.find((entry) => entry.instance.label === label)?.qr?.png ?? null;
    },
  };
}
