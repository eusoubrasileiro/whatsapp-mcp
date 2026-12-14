import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Logger } from "pino";
import { createRouter, type Route } from "./http-router.ts";
import { extFromMime, MAX_MEDIA_BYTES, sniffMimetype } from "./media-input.ts";
import { verifyMediaLink } from "./media-link.ts";
import { mimeFromExtension } from "./sniffed-media.ts";

export interface UploadServerOptions {
  /**
   * Persists the uploaded bytes and returns a publicly-readable URL. Injected
   * so tests can stub out the S3 layer; in `main.ts` it's bound to the
   * `putUpload` function from `storage.ts`.
   */
  putUpload: (params: {
    buffer: Buffer;
    mimetype: string;
    ext: string;
  }) => Promise<{ key: string; url: string }>;

  /**
   * If set, `POST /upload` requires `Authorization: Bearer <token>`. Match the
   * MCP endpoint's auth so the same secret unlocks both surfaces.
   * `GET /health` stays public so Traefik / Docker health probes work.
   */
  authToken?: string;

  maxBytes?: number;

  /**
   * Reads one stored object for `GET /media/t/…`; `null` when the key is not there. Without it
   * the media route does not exist. The route serves an object only for a link whose signature
   * and expiry check out (`media-link.ts`); the Bearer token is not asked for, since the links
   * are handed to clients that fetch them without it.
   */
  getMedia?: (key: string) => Promise<NodeJS.ReadableStream | null>;
}

const MEDIA_PREFIX = "/media/";
/** Every stored key starts with t/<tenant>/; nothing else is served, and no listing. */
const MEDIA_KEY = /^t\/[^/]+\/.+$/;

/**
 * Bridges the host-filesystem → remote-MCP-container gap for `send_file`.
 * The agent POSTs raw file bytes here, gets back a public URL, and passes
 * that URL to `send_file` — no base64 in the agent's context window.
 *
 * The endpoint sniffs the magic bytes (`sniffMimetype`) and rejects anything
 * unrecognised: this keeps random executables / oversized junk out of the
 * media bucket. WABA-specific MIME gating still happens at send time in
 * `assertMimeForType`, so this is a coarser first-pass filter.
 */
export function createUploadServer(logger: Logger, options: UploadServerOptions): Server {
  const maxBytes = options.maxBytes ?? MAX_MEDIA_BYTES;

  const routes: Route[] = [
    {
      method: "GET",
      path: "/health",
      handler: async (_req, res) => {
        sendJson(res, 200, { status: "ok" });
      },
    },
    {
      method: "POST",
      path: "/upload",
      auth: "bearer",
      handler: async (req, res) => {
        const body = await readBodyCapped(req, maxBytes);
        if (body === "too-large") {
          res.writeHead(413, { "content-type": "text/plain" });
          res.end(`payload exceeds ${maxBytes} bytes`);
          return;
        }

        if (body.length === 0) {
          res.writeHead(400, { "content-type": "text/plain" });
          res.end("empty body");
          return;
        }

        const mimetype = sniffMimetype(body);
        if (!mimetype) {
          res.writeHead(415, { "content-type": "text/plain" });
          res.end("unsupported media type (could not sniff MIME from bytes)");
          return;
        }

        const ext = extFromMime(mimetype);
        const { key, url: publicUrl } = await options.putUpload({
          buffer: body,
          mimetype,
          ext,
        });

        logger.info({ key, mimetype, size: body.length }, "upload stored");

        sendJson(res, 200, {
          url: publicUrl,
          key,
          mimetype,
          size: body.length,
        });
      },
    },
  ];

  const router = createRouter(routes, { logger, bearerToken: options.authToken });
  const getMedia = options.getMedia;
  if (!getMedia) return http.createServer(router);

  return http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!url.pathname.startsWith(`${MEDIA_PREFIX}t/`)) return router(req, res);
    void serveMedia(req, res, url, getMedia, logger);
  });
}

function isServableKey(key: string): boolean {
  if (!MEDIA_KEY.test(key) || key.includes("\\")) return false;
  return key.split("/").every((segment) => segment !== "." && segment !== "..");
}

async function serveMedia(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  getMedia: (key: string) => Promise<NodeJS.ReadableStream | null>,
  logger: Logger,
): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD", "content-type": "text/plain" });
    res.end("method not allowed");
    return;
  }

  let key: string;
  try {
    key = decodeURIComponent(url.pathname.slice(MEDIA_PREFIX.length));
  } catch {
    key = "";
  }
  const signed = verifyMediaLink(key, url.searchParams.get("exp"), url.searchParams.get("sig"));
  if (!isServableKey(key) || !signed) {
    // One answer for a bad key, a bad signature and an expired link: nothing to tell them apart.
    res.writeHead(403, { "content-type": "text/plain" });
    res.end("link invalid or expired");
    return;
  }

  try {
    const stream = await getMedia(key);
    if (!stream) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    const ext = key.split(".").pop() ?? "";
    res.writeHead(200, {
      "content-type": mimeFromExtension(ext) ?? "application/octet-stream",
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    });
    if (method === "HEAD") {
      (stream as Readable).destroy?.();
      res.end();
      return;
    }
    await pipeline(stream as Readable, res);
  } catch (err) {
    logger.error({ err, key }, "media read failed");
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("internal error");
    } else {
      res.destroy();
    }
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

async function readBodyCapped(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Buffer | "too-large"> {
  const declared = Number(req.headers["content-length"] ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    req.resume();
    return "too-large";
  }

  return await new Promise<Buffer | "too-large">((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;

    req.on("data", (chunk: Buffer) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        req.resume();
        resolve("too-large");
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (aborted) return;
      resolve(Buffer.concat(chunks));
    });

    req.on("error", (err) => {
      if (aborted) return;
      reject(err);
    });
  });
}
