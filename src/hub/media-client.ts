/**
 * The hub's side of `/internal/media` on an instance: what a number saves, chat by chat, and the
 * per-chat switch and deletion. An answer is checked field by field and rebuilt, never passed through.
 */
import type { Logger } from "pino";
import type { HubInstance } from "./config.ts";
import { callInstance, type InstanceAnswer } from "./instance-call.ts";

/** How long each question may take: the card's facts, the list, a switch, a deletion. */
export const FACTS_TIMEOUT_MS = 5_000;
const LIST_TIMEOUT_MS = 10_000;
const SWITCH_TIMEOUT_MS = 10_000;
/** The number answers a deletion within 15 seconds; this leaves room for the way there. */
const DELETE_TIMEOUT_MS = 20_000;

export const CHAT_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_NAME_CHARS = 80;

interface Chat {
  id: string;
  name: string | null;
  /** Only for a chat with no name. */
  last4?: string;
  kind: "group" | "person";
  files: number;
  bytes: number;
  last: string;
  save: boolean;
}

/** What a card says about a number's media. */
export interface MediaFacts {
  saved: { files: number; bytes: number };
  not_saved: { files: number; gone: number; failed: number; too_big: number; no_space: number };
  transcription: { enabled: boolean; seconds: number; max_seconds: number };
}

interface MediaOverview extends MediaFacts {
  autosave: boolean;
  chats: Chat[];
  truncated?: true;
}

/** `absent`: the number does not have the route. `failed`: it did not answer usefully. */
type MediaRead = { kind: "ok"; media: MediaOverview } | { kind: "absent" } | { kind: "failed" };

/** `unknown`: no such chat. `timeout`: the switch may or may not have happened. */
export type SwitchOutcome = "ok" | "unknown" | "failed" | "timeout";

/** The files the asker saw the chat hold. */
export interface Seen {
  id: string;
  files: number;
  bytes: number;
}

/** What a deletion answers: the status for the page, and the chat's numbers when there are any. */
export interface Deleted {
  status: 200 | 400 | 404 | 409 | 502 | 504;
  left?: Seen & { deleted: number };
}

export interface MediaClient {
  read(label: string, timeoutMs?: number): Promise<MediaRead>;
  setSave(label: string, id: string, save: boolean): Promise<SwitchOutcome>;
  deleteFiles(label: string, seen: Seen): Promise<Deleted>;
}

export interface MediaClientOptions {
  /** Shared with every instance's `HUB_INSTANCE_SECRET`. */
  secret: string;
  instances: HubInstance[];
  logger: Logger;
  /** Replaces every time limit. */
  timeoutMs?: number;
  /** Replaces the time limit of a deletion alone. */
  deleteTimeoutMs?: number;
}

type Raw = Record<string, unknown>;

const asRecord = (value: unknown): Raw | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Raw) : null;

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

/** A number of files or of bytes. */
export const isWhole = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

/** The record with exactly the listed counts, or `null` when one is missing or not a count. */
function counts<K extends string>(value: unknown, keys: readonly K[]): Record<K, number> | null {
  const raw = asRecord(value);
  if (!raw || !keys.every((key) => isCount(raw[key]))) return null;
  return Object.fromEntries(keys.map((key) => [key, raw[key]])) as Record<K, number>;
}

/** Control characters and the ones that change the direction of the text around them. */
const UNSHOWABLE = /[\p{Cc}\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]/gu;
/** The signs a phone number is written with, the invisible marks included. */
const NUMBER_SIGNS = /[\s\p{Pd}\p{Cf}+().]/gu;

/**
 * Another person's text, made safe to show. A name that is an address, or holds a full phone
 * number, is not a name to show: the instance already leaves those out, and this does not rely
 * on it.
 */
function shownName(value: string): string | null {
  const name = value.replace(UNSHOWABLE, "").trim();
  if (!name || /@(s\.whatsapp\.net|lid|g\.us|hosted)/.test(name)) return null;
  if (/^\d{8,}$/.test(name.replace(NUMBER_SIGNS, ""))) return null;
  const runs = name.match(/\d(?:[\s\p{Pd}\p{Cf}+().]*\d)*/gu) ?? [];
  if (runs.some((run) => run.replace(NUMBER_SIGNS, "").length >= 10)) return null;
  return [...name].slice(0, MAX_NAME_CHARS).join("");
}

function chatOf(value: unknown): Chat | null {
  const raw = asRecord(value);
  const size = counts(value, ["files", "bytes"]);
  if (!raw || !size) return null;
  const { id, name, kind, last, save, last4 } = raw;
  if (
    typeof id !== "string" ||
    !CHAT_ID_PATTERN.test(id) ||
    !(name === null || typeof name === "string") ||
    !(kind === "group" || kind === "person") ||
    typeof last !== "string" ||
    !DAY_PATTERN.test(last) ||
    typeof save !== "boolean"
  ) {
    return null;
  }
  const shown = name === null ? null : shownName(name);
  const digits =
    shown === null && typeof last4 === "string" && /^\d{4}$/.test(last4) ? { last4 } : {};
  return { id, name: shown, ...digits, kind, ...size, last, save };
}

function overviewOf(value: unknown): MediaOverview | null {
  const raw = asRecord(value);
  if (!raw || typeof raw.autosave !== "boolean" || !Array.isArray(raw.chats)) return null;
  const saved = counts(raw.saved, ["files", "bytes"]);
  // A number not yet updated sends no `no_space`.
  const notSaved = counts({ no_space: 0, ...asRecord(raw.not_saved) }, [
    "files",
    "gone",
    "failed",
    "too_big",
    "no_space",
  ]);
  const spoken = counts(raw.transcription, ["seconds", "max_seconds"]);
  const enabled = asRecord(raw.transcription)?.enabled;
  const chats = raw.chats.map(chatOf);
  if (!saved || !notSaved || !spoken || typeof enabled !== "boolean") return null;
  if (!chats.every((chat): chat is Chat => chat !== null)) return null;
  return {
    autosave: raw.autosave,
    saved,
    not_saved: notSaved,
    transcription: { enabled, ...spoken },
    chats,
    ...(raw.truncated === true ? { truncated: true as const } : {}),
  };
}

/** A 409 deleted nothing, and the number does not say so. */
function deletedOf(status: 200 | 409 | 502, value: unknown, asked: string): Deleted {
  const raw = asRecord(value);
  const { id, files, bytes } = raw ?? {};
  const deleted = status === 409 ? 0 : raw?.deleted;
  if (id !== asked || !isWhole(deleted) || !isWhole(files) || !isWhole(bytes)) {
    return { status: 502 };
  }
  return { status, left: { id: asked, deleted, files, bytes } };
}

export function createMediaClient(options: MediaClientOptions): MediaClient {
  const { secret, instances, logger } = options;
  /** The last status logged per number. A number that always answered has none. */
  const logged = new Map<string, number | null>();

  function report(label: string, status: number | null): void {
    const before = logged.has(label) ? logged.get(label) : 200;
    if (before === status) return;
    logged.set(label, status);
    logger.info({ label, status }, "hub: media answer of a number changed");
  }

  const call = (label: string, path: string, timeoutMs: number, body?: Raw) =>
    callInstance({
      secret,
      instances,
      label,
      path,
      body,
      timeoutMs: options.timeoutMs ?? timeoutMs,
    });
  const deleteTimeoutMs = options.deleteTimeoutMs ?? options.timeoutMs ?? DELETE_TIMEOUT_MS;

  function readOf(answer: InstanceAnswer): MediaRead {
    if (answer.status === 404) return { kind: "absent" };
    const media = answer.status === 200 ? overviewOf(answer.data) : null;
    return media ? { kind: "ok", media } : { kind: "failed" };
  }

  return {
    async read(label, timeoutMs = LIST_TIMEOUT_MS) {
      const answer = await call(label, "/internal/media", timeoutMs);
      const read = readOf(answer);
      report(label, read.kind === "failed" && answer.status === 200 ? null : answer.status);
      return read;
    },

    async setSave(label, id, save) {
      const answer = await call(label, "/internal/media/chat", SWITCH_TIMEOUT_MS, { id, save });
      if (answer.status === null) return answer.timedOut ? "timeout" : "failed";
      if (answer.status === 404) return "unknown";
      const data = asRecord(answer.data);
      return answer.status === 200 && data?.id === id && data.save === save ? "ok" : "failed";
    },

    async deleteFiles(label, { id, files, bytes }) {
      const answer = await callInstance({
        secret,
        instances,
        label,
        path: "/internal/media/chat/delete",
        body: { id, files, bytes },
        timeoutMs: deleteTimeoutMs,
      });
      const { status } = answer;
      if (status === null) return { status: answer.timedOut ? 504 : 502 };
      if (status === 404 || status === 400) return { status };
      if (status !== 200 && status !== 409 && status !== 502) return { status: 502 };
      return deletedOf(status, answer.data, id);
    },
  };
}
