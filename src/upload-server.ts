import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Logger } from "pino";
import { createRouter, type Route } from "./http-router.ts";
import { extFromMime, MAX_MEDIA_BYTES, sniffMimetype } from "./media-input.ts";
import { renderUploadLinkPage } from "./upload-link-page.ts";
import { type UploadLinkStore, uploadLinks, uploadLinkToken } from "./upload-links.ts";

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

  /** A connected app's key, accepted besides `authToken` (`app-keys.ts`). */
  acceptsAppKey?: (key: string) => boolean;

  maxBytes?: number;

  /** One-time upload links (`upload-links.ts`); the process-wide store unless a test injects one. */
  links?: UploadLinkStore;
}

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
  const links = options.links ?? uploadLinks;

  /** Reads, checks and stores one upload; answers the request itself when it fails. */
  async function store(req: IncomingMessage, res: ServerResponse): Promise<StoredUpload | null> {
    const body = await readBodyCapped(req, maxBytes);
    if (body === "too-large") {
      sendText(res, 413, `payload exceeds ${maxBytes} bytes`);
      return null;
    }

    if (body.length === 0) {
      sendText(res, 400, "empty body");
      return null;
    }

    const mimetype = sniffMimetype(body);
    if (!mimetype) {
      sendText(res, 415, "unsupported media type (could not sniff MIME from bytes)");
      return null;
    }

    const ext = extFromMime(mimetype);
    const { key, url } = await options.putUpload({ buffer: body, mimetype, ext });
    logger.info({ key, mimetype, size: body.length }, "upload stored");
    return { url, key, mimetype, size: body.length };
  }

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
        const stored = await store(req, res);
        if (stored) sendJson(res, 200, stored);
      },
    },
  ];

  const router = createRouter(routes, {
    logger,
    bearerToken: options.authToken,
    acceptsBearer: options.acceptsAppKey,
  });

  /**
   * `/upload?t=<token>` is a one-time link (`upload-links.ts`): it needs no bearer, because the
   * token is the permission. Its token is never logged, so its failures are logged here and not
   * by the router, which logs the URL.
   */
  async function linkUpload(req: IncomingMessage, res: ServerResponse, token: string) {
    const method = (req.method ?? "GET").toUpperCase();
    if (method === "GET") {
      sendHtml(
        res,
        200,
        renderUploadLinkPage(links.stateOf(token).state, req.headers["accept-language"]),
      );
      return;
    }
    if (method !== "POST") {
      res.writeHead(405, { allow: "GET, POST", "content-type": "text/plain" });
      res.end("method not allowed");
      return;
    }
    if (!links.take(token)) {
      req.resume();
      sendText(res, 410, "this upload link was already used or has expired");
      return;
    }
    let stored: StoredUpload | null = null;
    try {
      stored = await store(req, res);
    } catch (err) {
      logger.error({ err }, "upload through a one-time link failed");
      if (!res.headersSent) sendText(res, 500, "internal error");
    } finally {
      if (stored) links.complete(token, stored);
      else links.release(token);
    }
    if (stored) sendJson(res, 200, stored);
  }

  return http.createServer((req, res) => {
    const token = uploadLinkToken(req.url ?? "/");
    if (token) {
      void linkUpload(req, res, token);
      return;
    }
    void router(req, res);
  });
}

interface StoredUpload {
  url: string;
  key: string;
  mimetype: string;
  size: number;
}

function sendText(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, { "content-type": "text/plain" });
  res.end(text);
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  res.end(html);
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
