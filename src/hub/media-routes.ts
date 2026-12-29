/** The hub's two media routes. Both need the PIN session; the switch also the form token. */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { PinGate } from "./auth.ts";
import { readBody, send } from "./http.ts";
import { CHAT_ID_PATTERN, type MediaClient, type SwitchOutcome } from "./media-client.ts";

/** `{"id":"<22 characters>","save":false}` and some room. */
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

function switchOf(body: string): { id: string; save: boolean } | null {
  try {
    const { id, save } = JSON.parse(body) as Record<string, unknown>;
    return typeof id === "string" && CHAT_ID_PATTERN.test(id) && typeof save === "boolean"
      ? { id, save }
      : null;
  } catch {
    return null;
  }
}

export function createMediaRoutes({ client, gate, publicUrl }: MediaRoutesOptions) {
  /** A scope of its own, so this token opens no other form. */
  const scope = (label: string) => `media:${label}`;

  return {
    async list(req: IncomingMessage, res: ServerResponse, label: string): Promise<void> {
      const read = await client.read(label);
      if (read.kind !== "ok") return json(res, read.kind === "absent" ? 404 : 502, {});
      const csrf = gate.csrfToken(req.headers.cookie, scope(label));
      json(res, 200, { ...read.media, csrf });
    },

    async setSave(req: IncomingMessage, res: ServerResponse, label: string): Promise<void> {
      const token = req.headers["x-csrf-token"];
      const origin = req.headers.origin;
      if (
        !gate.csrfMatches(
          req.headers.cookie,
          scope(label),
          typeof token === "string" ? token : "",
        ) ||
        (origin !== undefined && origin !== publicUrl)
      ) {
        return json(res, 403, {});
      }
      const body = await readBody(req, MAX_BODY_BYTES);
      if (body === null) {
        send(res, 413, { "content-type": "text/plain", connection: "close" }, "too large");
        return;
      }
      const wanted = switchOf(body);
      if (!wanted) return json(res, 400, {});
      const outcome = await client.setSave(label, wanted.id, wanted.save);
      json(res, OUTCOME_STATUS[outcome], outcome === "ok" ? wanted : {});
    },
  };
}
