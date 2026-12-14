import type { HubInstance } from "./config.ts";

/** How long the hub waits for an instance to answer about its connected apps. */
const APPS_TIMEOUT_MS = 10_000;
const ID_PATTERN = /^[0-9a-f]{12}$/;
const REQUEST_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const KEY_PATTERN = /^wak_[A-Za-z0-9_-]{43}$/;

/** One connected app as the hub shows it. Never its key. */
export interface AppKeyView {
  id: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
}

/**
 * The hub's side of `/internal/app-keys` and `/internal/oauth-request` on an instance. Every
 * call reaches the instance named `label` and only that one, never throws, and passes on only
 * the fields it checked: `null` means the instance refused, failed or said something unexpected.
 */
export interface AppsClient {
  list(label: string): Promise<AppKeyView[] | null>;
  /** A new key, shown to the person once and never kept by the hub. */
  create(label: string, name: string): Promise<{ name: string; key: string } | "full" | null>;
  revoke(label: string, id: string): Promise<boolean>;
  /** The app asking to sign in (its callback's host), or `null` for an unknown request. */
  describe(label: string, request: string): Promise<{ app: string } | null>;
  approve(label: string, request: string): Promise<{ location: string } | "full" | null>;
  deny(label: string, request: string): Promise<{ location: string } | null>;
}

export interface AppsClientOptions {
  /** Shared with every instance's `HUB_INSTANCE_SECRET`. */
  secret: string;
  instances: HubInstance[];
  timeoutMs?: number;
}

const isText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

function keyView(value: unknown): AppKeyView | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (
    !isText(v.id, 12) ||
    !ID_PATTERN.test(v.id) ||
    !isText(v.name, 60) ||
    !isText(v.created_at, 40) ||
    !(v.last_used_at === null || isText(v.last_used_at, 40))
  ) {
    return null;
  }
  return { id: v.id, name: v.name, created_at: v.created_at, last_used_at: v.last_used_at };
}

/** A place to send the person's browser: an http(s) address the instance built, or `null`. */
function location(value: unknown): { location: string } | null {
  const raw = (value as { location?: unknown } | null)?.location;
  if (!isText(raw, 2048)) return null;
  const url = URL.parse(raw);
  return url && (url.protocol === "https:" || url.protocol === "http:")
    ? { location: url.href }
    : null;
}

export function createAppsClient(options: AppsClientOptions): AppsClient {
  const { secret, instances } = options;
  const timeoutMs = options.timeoutMs ?? APPS_TIMEOUT_MS;

  /** The status and JSON body of one call, or `null` when it could not be made or read. */
  async function call(
    label: string,
    path: string,
    body?: Record<string, string>,
  ): Promise<{ status: number; data: unknown } | null> {
    const instance = instances.find((candidate) => candidate.label === label);
    if (!instance) return null;
    try {
      const res = await fetch(`${instance.baseUrl}${path}`, {
        method: body ? "POST" : "GET",
        headers: {
          authorization: `Bearer ${secret}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        // A redirect would carry the secret somewhere the operator never configured.
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data: unknown = await res.json().catch(() => null);
      return { status: res.status, data };
    } catch {
      return null;
    }
  }

  return {
    async list(label) {
      const answer = await call(label, "/internal/app-keys");
      const keys = (answer?.data as { keys?: unknown } | null)?.keys;
      if (answer?.status !== 200 || !Array.isArray(keys)) return null;
      const views = keys.map(keyView);
      return views.every((view): view is AppKeyView => view !== null) ? views : null;
    },

    async create(label, name) {
      const answer = await call(label, "/internal/app-keys", { name });
      if (answer?.status === 409) return "full";
      const data = answer?.data as { name?: unknown; key?: unknown } | null;
      if (answer?.status !== 201 || !isText(data?.name, 60) || !isText(data?.key, 64)) return null;
      return KEY_PATTERN.test(data.key) ? { name: data.name, key: data.key } : null;
    },

    async revoke(label, id) {
      if (!ID_PATTERN.test(id)) return false;
      const answer = await call(label, "/internal/app-keys/revoke", { id });
      return answer?.status === 200 && (answer.data as { revoked?: unknown })?.revoked === true;
    },

    async describe(label, request) {
      if (!REQUEST_PATTERN.test(request)) return null;
      const answer = await call(label, `/internal/oauth-request?id=${request}`);
      const app = (answer?.data as { app?: unknown } | null)?.app;
      return answer?.status === 200 && isText(app, 255) ? { app } : null;
    },

    async approve(label, request) {
      if (!REQUEST_PATTERN.test(request)) return null;
      const answer = await call(label, "/internal/oauth-request/approve", { id: request });
      if (answer?.status === 409) return "full";
      return answer?.status === 200 ? location(answer.data) : null;
    },

    async deny(label, request) {
      if (!REQUEST_PATTERN.test(request)) return null;
      const answer = await call(label, "/internal/oauth-request/deny", { id: request });
      return answer?.status === 200 ? location(answer.data) : null;
    },
  };
}
