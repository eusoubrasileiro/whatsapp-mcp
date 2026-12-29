import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";

/** A form is a PIN and a few tokens: anything longer is refused. */
const MAX_FORM_BYTES = 2048;

/**
 * Who is asking, for the attempt counters. Behind the proxy that is the LAST entry of
 * `X-Forwarded-For` (the proxy appends the peer it saw; earlier entries are the client's to
 * invent), otherwise the socket's own peer.
 */
export function clientAddress(
  headers: IncomingHttpHeaders,
  remoteAddress: string | undefined,
): string {
  const forwarded = headers["x-forwarded-for"];
  if (typeof forwarded === "string") return (forwarded.split(",").pop() ?? "").trim();
  return remoteAddress ?? "unknown";
}

export function pathOf(url: string): string {
  const queryAt = url.indexOf("?");
  return queryAt === -1 ? url : url.slice(0, queryAt);
}

export function send(
  res: ServerResponse,
  status: number,
  headers: Record<string, string>,
  body: string | Buffer,
): void {
  res.writeHead(status, {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "same-origin", // not no-referrer: that makes browsers post `Origin: null`
    ...headers,
  });
  res.end(body);
}

export function sendHtml(
  res: ServerResponse,
  status: number,
  nonce: string,
  html: string,
  extra: Record<string, string> = {},
): void {
  send(
    res,
    status,
    {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": [
        "default-src 'none'",
        "img-src 'self'",
        `style-src 'nonce-${nonce}'`,
        `script-src 'nonce-${nonce}'`,
        "connect-src 'self'",
        "form-action 'self'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
      ...extra,
    },
    html,
  );
}

export function notFound(res: ServerResponse): void {
  send(res, 404, { "content-type": "text/plain; charset=utf-8" }, "not found");
}

/** The request body as text, or `null` when it is longer than `limit` bytes. */
export function readBody(req: IncomingMessage, limit: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLong = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (tooLong) return;
      if (size > limit) {
        tooLong = true;
        chunks.length = 0;
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** The posted form, or `null` after answering 413 to one longer than a form can be. */
export async function readForm(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<URLSearchParams | null> {
  const body = await readBody(req, MAX_FORM_BYTES);
  if (body !== null) return new URLSearchParams(body);
  send(res, 413, { "content-type": "text/plain; charset=utf-8", connection: "close" }, "too large");
  return null;
}
