/**
 * Signed, expiring links to stored media.
 *
 * The media store is private: no object can be read by its key alone. A link this server hands
 * out (`download_media`, `/upload`) carries `exp` (unix seconds) and `sig`, an HMAC-SHA256 of the
 * key and that expiry, and the upload server's `GET /media/t/…` route streams the object only
 * while the signature matches and `exp` is in the future.
 *
 * The signing key is `MEDIA_LINK_SECRET` when it is set (32 characters or more). Otherwise it is
 * derived from `MCP_AUTH_TOKEN`, so a deployment needs no new setting; rotating the token voids
 * every link handed out before. With neither (a development machine running open), a random key
 * is made per process, so links stop working at restart and never verify on another process.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const DEFAULT_MEDIA_LINK_TTL_S = 3600;
/** A week: a longer-lived link is a standing public URL again. */
const MAX_MEDIA_LINK_TTL_S = 7 * 24 * 3600;
const MIN_SECRET_LENGTH = 32;
const DERIVATION_LABEL = "whatsapp-mcp media links v1";

let cachedSecret: Buffer | null = null;

/** Lifetime of a new link: `MEDIA_LINK_TTL_S` when it is a whole number in 1..604800, else 3600. */
export function readMediaLinkTtlS(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MEDIA_LINK_TTL_S?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_MEDIA_LINK_TTL_S;
  const n = Number(raw);
  return n >= 1 && n <= MAX_MEDIA_LINK_TTL_S ? n : DEFAULT_MEDIA_LINK_TTL_S;
}

/** The key both the signer and the media route use; read once per process. */
export function mediaLinkSecret(env: NodeJS.ProcessEnv = process.env): Buffer {
  if (cachedSecret) return cachedSecret;
  const explicit = env.MEDIA_LINK_SECRET?.trim();
  const token = env.MCP_AUTH_TOKEN?.trim();
  if (explicit && explicit.length >= MIN_SECRET_LENGTH) {
    cachedSecret = Buffer.from(explicit, "utf8");
  } else if (token) {
    cachedSecret = createHmac("sha256", token).update(DERIVATION_LABEL).digest();
  } else {
    cachedSecret = randomBytes(32);
  }
  return cachedSecret;
}

/** Tests only: forget the key so the next call reads the environment again. */
export function resetMediaLinkSecret(): void {
  cachedSecret = null;
}

function signature(key: string, exp: number, secret: Buffer): Buffer {
  return createHmac("sha256", secret).update(`${key}\n${exp}`).digest();
}

/** `exp` and `sig` for one object key, valid for `ttlS` seconds from `nowMs`. */
export function signMediaKey(
  key: string,
  opts: { nowMs?: number; ttlS?: number; secret?: Buffer } = {},
): { exp: number; sig: string } {
  const now = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  const exp = now + (opts.ttlS ?? readMediaLinkTtlS());
  const sig = signature(key, exp, opts.secret ?? mediaLinkSecret()).toString("base64url");
  return { exp, sig };
}

/** True when `sig` signs `key` with `exp`, and `exp` has not passed. Constant-time compare. */
export function verifyMediaLink(
  key: string,
  expRaw: string | null,
  sigRaw: string | null,
  opts: { nowMs?: number; secret?: Buffer } = {},
): boolean {
  if (!expRaw || !sigRaw || !/^\d{1,12}$/.test(expRaw)) return false;
  const exp = Number(expRaw);
  if (exp <= Math.floor((opts.nowMs ?? Date.now()) / 1000)) return false;
  let given: Buffer;
  try {
    given = Buffer.from(sigRaw, "base64url");
  } catch {
    return false;
  }
  const expected = signature(key, exp, opts.secret ?? mediaLinkSecret());
  return given.length === expected.length && timingSafeEqual(given, expected);
}
