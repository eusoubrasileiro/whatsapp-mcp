/**
 * One-time upload links: the way to get a file onto this server without its key.
 *
 * `create_upload_link` issues one; a person opens it and picks a file, or an agent POSTs bytes to
 * it, with no `Authorization` header. The link takes one upload. After that the same link stands
 * for the stored file, so `send_file` takes it as `file_path` and sends what was uploaded.
 *
 * The token rides the URL, so it is a bearer secret: random, short-lived, single-use and never
 * logged. State is in memory only: a link dies with the process, which is the right lifetime for
 * a file someone is about to send.
 */

import { randomBytes } from "node:crypto";

interface UploadedFile {
  url: string;
  mimetype: string;
  size: number;
}

interface UploadLink {
  token: string;
  /** Epoch ms after which nothing can be uploaded to the link. */
  expiresAt: number;
}

type UploadLinkState =
  | { state: "open" }
  | { state: "uploaded"; file: UploadedFile }
  | { state: "unknown" };

export interface UploadLinkStore {
  issue(): UploadLink;
  /** Reserve an open link for one upload; `false` when it is unknown, used, expired or busy. */
  take(token: string): boolean;
  /** The upload under `take` failed: the link opens again. */
  release(token: string): void;
  /** The upload under `take` was stored. */
  complete(token: string, file: UploadedFile): void;
  stateOf(token: string): UploadLinkState;
}

export interface UploadLinkStoreOpts {
  /** How long a link takes an upload (default 30 min). */
  ttlMs?: number;
  /** How long a used link still stands for its file (default 24 h). */
  keepMs?: number;
  /** Links kept at once; the oldest goes first (default 100). */
  max?: number;
  now?: () => number;
  generateToken?: () => string;
}

interface Entry {
  status: "open" | "busy" | "uploaded";
  until: number;
  file?: UploadedFile;
}

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

function defaultToken(): string {
  return randomBytes(32).toString("base64url");
}

export function createUploadLinkStore(opts: UploadLinkStoreOpts = {}): UploadLinkStore {
  const ttlMs = opts.ttlMs ?? 30 * 60_000;
  const keepMs = opts.keepMs ?? 24 * 60 * 60_000;
  const max = opts.max ?? 100;
  const now = opts.now ?? Date.now;
  const generateToken = opts.generateToken ?? defaultToken;
  const links = new Map<string, Entry>();

  function live(token: string): Entry | null {
    const entry = links.get(token);
    if (!entry) return null;
    if (entry.until <= now()) {
      links.delete(token);
      return null;
    }
    return entry;
  }

  return {
    issue() {
      const token = generateToken();
      const until = now() + ttlMs;
      links.set(token, { status: "open", until });
      while (links.size > max) {
        const oldest = links.keys().next().value as string;
        links.delete(oldest);
      }
      return { token, expiresAt: until };
    },
    take(token) {
      const entry = live(token);
      if (entry?.status !== "open") return false;
      entry.status = "busy";
      return true;
    },
    release(token) {
      const entry = live(token);
      if (entry?.status === "busy") entry.status = "open";
    },
    complete(token, file) {
      const entry = links.get(token);
      if (entry?.status !== "busy") return;
      entry.status = "uploaded";
      entry.file = file;
      entry.until = now() + keepMs;
    },
    stateOf(token) {
      const entry = live(token);
      if (entry?.status === "uploaded" && entry.file)
        return { state: "uploaded", file: entry.file };
      if (entry) return { state: "open" };
      return { state: "unknown" };
    },
  };
}

/** Process-wide store: the tool issues, the upload server takes, `send_file` resolves. */
export const uploadLinks: UploadLinkStore = createUploadLinkStore();

/** The token in an upload link (`…/upload?t=<token>`), or `null` when `input` is not one. */
export function uploadLinkToken(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input, "http://local");
  } catch {
    return null;
  }
  if (!/\/upload$/.test(url.pathname)) return null;
  const token = url.searchParams.get("t");
  return token && TOKEN.test(token) ? token : null;
}

/**
 * What `send_file` sends for `filePath`: the stored file when it is a link this server issued and
 * something was uploaded to it, `filePath` itself when it is no such link. `uploadUrl` is this
 * server's public upload address; a URL anywhere else is never taken for one of its links.
 */
export function resolveUploadLink(
  filePath: string,
  uploadUrl: string | null,
  store: UploadLinkStore = uploadLinks,
): string {
  if (!uploadUrl || !isSameEndpoint(filePath, uploadUrl)) return filePath;
  const token = uploadLinkToken(filePath);
  if (!token) return filePath;
  const found = store.stateOf(token);
  if (found.state === "uploaded") return found.file.url;
  if (found.state === "open") {
    throw new Error(
      "send_file: nothing has been uploaded to that link yet. Wait until the file is uploaded, then send again.",
    );
  }
  throw new Error(
    "send_file: that upload link has expired or was already replaced. Make a new one with create_upload_link.",
  );
}

function isSameEndpoint(input: string, endpoint: string): boolean {
  try {
    const a = new URL(input);
    const b = new URL(endpoint);
    return a.origin === b.origin && a.pathname === b.pathname;
  } catch {
    return false;
  }
}
