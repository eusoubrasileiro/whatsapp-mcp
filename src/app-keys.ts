/**
 * Access keys for the apps connected to this line, one per app, so the line's own
 * `MCP_AUTH_TOKEN` never has to leave the server. A key is shown once, when it is made (on the
 * hub page, or handed to an app at the end of its OAuth sign-in), and only its SHA-256 is kept.
 * Revoking one key cuts off that app alone.
 *
 * The keys live in `app-keys.json` in the data directory, written whole (temp file, then rename)
 * with mode 600. A file that cannot be read or parsed counts as no keys: every app key stops
 * working, which is the safe direction, and the line's own token is untouched.
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const APP_KEYS_FILE = "app-keys.json";
/** The most keys one line holds; making one more is refused. */
export const MAX_APP_KEYS = 50;
/** The longest app name kept, in characters. */
export const MAX_APP_NAME_LENGTH = 60;
/** Last use is written to disk at most this often per key, so a busy app does not rewrite the file per call. */
const LAST_USED_WRITE_INTERVAL_MS = 10 * 60 * 1000;
const KEY_PREFIX = "wak_";

/** What the hub may show about a key. Never the key itself. */
interface AppKeyInfo {
  id: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
}

interface StoredKey extends AppKeyInfo {
  /** SHA-256 of the key, hex. */
  hash: string;
}

export interface AppKeys {
  /** Makes a key for `name`. The key is in the result and nowhere else. `null` when the line already holds `MAX_APP_KEYS`. */
  create(name: string): { info: AppKeyInfo; key: string } | null;
  /** Every key, oldest first. */
  list(): AppKeyInfo[];
  /** Removes the key `id`. False when there was none. */
  revoke(id: string): boolean;
  /** True when `key` is a key this line holds. Records its use. */
  verify(key: string): boolean;
}

export interface AppKeysOptions {
  /** The file the keys are kept in. */
  file: string;
  /** Epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number;
  /** Told once when an existing file cannot be read, so the operator learns why keys stopped working. */
  onUnreadable?: (reason: string) => void;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** A name a person can read on the hub: control characters dropped, spaces collapsed, cut to length. */
export function cleanAppName(raw: string): string {
  return (
    raw
      // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_APP_NAME_LENGTH)
  );
}

function isStoredKey(value: unknown): value is StoredKey {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    typeof v.name === "string" &&
    typeof v.hash === "string" &&
    /^[0-9a-f]{64}$/.test(v.hash) &&
    typeof v.created_at === "string" &&
    (v.last_used_at === null || typeof v.last_used_at === "string")
  );
}

function load(file: string, onUnreadable: (reason: string) => void): StoredKey[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    onUnreadable(`${APP_KEYS_FILE} cannot be read`);
    return [];
  }
  try {
    const data: unknown = JSON.parse(text);
    if (Array.isArray(data) && data.every(isStoredKey)) return data;
  } catch {
    // reported below
  }
  onUnreadable(`${APP_KEYS_FILE} is not valid`);
  return [];
}

export function createAppKeys(options: AppKeysOptions): AppKeys {
  const { file } = options;
  const now = options.now ?? (() => Date.now());
  let keys = load(file, options.onUnreadable ?? (() => {}));
  /** Epoch ms of the last write of each key's last use. */
  const lastWritten = new Map<string, number>();

  function persist(nextKeys: StoredKey[]): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(nextKeys), { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  const info = ({ id, name, created_at, last_used_at }: StoredKey): AppKeyInfo => ({
    id,
    name,
    created_at,
    last_used_at,
  });

  return {
    create(name) {
      if (keys.length >= MAX_APP_KEYS) return null;
      const key = `${KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
      const stored: StoredKey = {
        id: randomBytes(6).toString("hex"),
        name: cleanAppName(name) || "app",
        hash: sha256(key),
        created_at: new Date(now()).toISOString(),
        last_used_at: null,
      };
      const next = [...keys, stored];
      persist(next);
      keys = next;
      return { info: info(stored), key };
    },

    list() {
      return keys.map(info);
    },

    revoke(id) {
      const at = keys.findIndex((key) => key.id === id);
      if (at === -1) return false;
      const next = keys.filter((_, index) => index !== at);
      persist(next);
      keys = next;
      lastWritten.delete(id);
      return true;
    },

    verify(key) {
      if (!key.startsWith(KEY_PREFIX)) return false;
      const hash = sha256(key);
      const found = keys.find((stored) => stored.hash === hash);
      if (!found) return false;
      const at = now();
      found.last_used_at = new Date(at).toISOString();
      if (at - (lastWritten.get(found.id) ?? 0) >= LAST_USED_WRITE_INTERVAL_MS) {
        lastWritten.set(found.id, at);
        try {
          persist(keys);
        } catch {
          // Last use is a courtesy: a full disk must not refuse a valid key.
        }
      }
      return true;
    },
  };
}

/** Where a line keeps its app keys: `app-keys.json` in its data directory. */
export function appKeysFile(env: NodeJS.ProcessEnv = process.env): string {
  const dataDir = env.WHATSAPP_MCP_DATA_DIR || ".";
  return path.join(dataDir, APP_KEYS_FILE);
}
