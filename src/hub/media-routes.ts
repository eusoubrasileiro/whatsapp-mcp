/** The hub's three media routes. All need the PIN session; a change also the form token. */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { PinGate } from "./auth.ts";
import { readBody, send } from "./http.ts";
import {
  CHAT_ID_PATTERN,
  isWhole,
  type MediaClient,
  type Seen,
  type SwitchOutcome,
} from "./media-client.ts";

/** A chat's id with a switch position or two counts, and some room. */
const MAX_BODY_BYTES = 256;

const OUTCOME_STATUS: Record<SwitchOutcome, number> = {
  ok: 200,
  unknown: 404,
  failed: 502,
  timeout: 504,
};

export interface MediaRoutesOptions {
  client: MediaClient;
  gate: PinGate;
  publicUrl: string;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  send(res, status, { "content-type": "application/json; charset=utf-8" }, JSON.stringify(body));
}

/** The posted record when its `id` is a chat's, else `null`. */
function chatBody(body: string): (Record<string, unknown> & { id: string }) | null {
  try {
    const posted = JSON.parse(body) as Record<string, unknown>;
    const { id } = posted;
    return typeof id === "string" && CHAT_ID_PATTERN.test(id) ? { ...posted, id } : null;
  } catch {
    return null;
  }
}

function switchOf(body: string): { id: string; save: boolean } | null {
  const { id, save } = chatBody(body) ?? ({} as Record<string, unknown>);
  return typeof id === "string" && typeof save === "boolean" ? { id, save } : null;
}

function seenOf(body: string): Seen | null {
  const { id, files, bytes } = chatBody(body) ?? ({} as Record<string, unknown>);
  return typeof id === "string" && isWhole(files) && isWhole(bytes) ? { id, files, bytes } : null;
}

export function createMediaRoutes({ client, gate, publicUrl }: MediaRoutesOptions) {
  /** A scope of its own, so this token opens no other form. */
  const scope = (label: string) => `media:${label}`;

  /** What a change posted, or `null` after refusing it: the form token, the origin, the body. */
  async function change<T>(
    req: IncomingMessage,
    res: ServerResponse,
    label: string,
    parse: (body: string) => T | null,
  ): Promise<T | null> {
    const token = req.headers["x-csrf-token"];
    const origin = req.headers.origin;
    if (
      !gate.csrfMatches(req.headers.cookie, scope(label), typeof token === "string" ? token : "") ||
      (origin !== undefined && origin !== publicUrl)
    ) {
      json(res, 403, {});
      return null;
    }
    const body = await readBody(req, MAX_BODY_BYTES);
    if (body === null) {
      send(res, 413, { "content-type": "text/plain", connection: "close" }, "too large");
      return null;
    }
    const posted = parse(body);
    if (!posted) json(res, 400, {});
    return posted;
  }

  return {
    async list(req: IncomingMessage, res: ServerResponse, label: string): Promise<void> {
      const read = await client.read(label);
      if (read.kind !== "ok") return json(res, read.kind === "absent" ? 404 : 502, {});
      const csrf = gate.csrfToken(req.headers.cookie, scope(label));
      json(res, 200, { ...read.media, csrf });
    },

    async setSave(req: IncomingMessage, res: ServerResponse, label: string): Promise<void> {
      const wanted = await change(req, res, label, switchOf);
      if (!wanted) return;
      const outcome = await client.setSave(label, wanted.id, wanted.save);
      json(res, OUTCOME_STATUS[outcome], outcome === "ok" ? wanted : {});
    },

    async deleteFiles(req: IncomingMessage, res: ServerResponse, label: string): Promise<void> {
      const seen = await change(req, res, label, seenOf);
      if (!seen) return;
      const { status, left } = await client.deleteFiles(label, seen);
      json(res, status, left ?? {});
    },
  };
}
