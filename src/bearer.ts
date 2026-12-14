import { createHash, timingSafeEqual } from "node:crypto";

const digest = (text: string) => createHash("sha256").update(text).digest();

/**
 * True when `authorization` is exactly `Bearer <secret>`. Both sides are hashed first, so the
 * compare takes the same time whatever the lengths and wherever the first difference is. An
 * empty secret, or a header with nothing after `Bearer `, never matches.
 */
export function isBearerOf(authorization: string | undefined, secret: string): boolean {
  const given = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";
  const match = timingSafeEqual(digest(given), digest(secret));
  return given !== "" && secret !== "" && match;
}
