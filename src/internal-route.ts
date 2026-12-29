/** What the routes only the hub may call (`/internal/…` on the status port) have in common. */
import type http from "node:http";
import { isBearerOf } from "./hub-instance-secret.ts";

const MAX_INTERNAL_BODY_BYTES = 2048;

/** A small JSON object posted by the hub, or `null` when it is too long or not an object. */
export async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_INTERNAL_BODY_BYTES) return null;
    chunks.push(chunk as Buffer);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;

/**
 * Answers an empty 401 to anything but the hub's secret, compared in constant time, before the
 * handler reads the body.
 */
export function hubOnly(secret: string, handler: Handler): Handler {
  return async (req, res) => {
    if (!isBearerOf(req.headers.authorization, secret)) {
      res.writeHead(401);
      res.end();
      return;
    }
    await handler(req, res);
  };
}
