import http, { type Server } from "node:http";
import type { ConnectionState } from "@amiticia/baileys-client";
import type { Logger } from "pino";
import QRCode from "qrcode";
import type { AppKeys } from "./app-keys.ts";
import { CLOCK_RESETTING_STATUSES, LIVE_STATUSES } from "./connection-status.ts";
import { readNonNegativeNumber } from "./env-config.ts";
import { createRouter, type Route } from "./http-router.ts";
import { isBearerOf } from "./hub-instance-secret.ts";
import { type InstanceIdentity, phoneLast4 } from "./instance-identity.ts";
import type { OAuthRequests } from "./oauth.ts";

function readGraceSeconds(): number {
  return readNonNegativeNumber(process.env.HEALTH_DISCONNECTED_GRACE_S, 300);
}

export type QrServerOptions = {
  /** Injectable clock in epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number;
  /**
   * Seconds the socket may stay non-live before `/health` answers 503.
   * Defaults to `HEALTH_DISCONNECTED_GRACE_S` (300). `0` disables the 503
   * entirely, so an operator can stop a restart loop without a redeploy.
   */
  disconnectedGraceS?: number;
  /**
   * Which WhatsApp line this server is. When set, `/health` gains `instance` and
   * `phone_last4`; when unset or `null` it is byte-identical to before.
   */
  identity?: InstanceIdentity | null;
  /**
   * Live accessor for the paired account's own phone-number JID (`socket.user.id`), the source
   * of `phone_last4` while a user is paired. Without it `phone_last4` can only come from
   * `EXPECTED_WA_NUMBER`.
   */
  pairedUserId?: () => string | null | undefined;
  /**
   * Lets the hub unlink this number: `POST /internal/unlink`, answered only to
   * `Authorization: Bearer <secret>`. The use case is injected (this module must not reach the
   * WhatsApp adapter); `run` resolves `true` when it logged a connected number out and `false`
   * when there was nothing to log out. Unset or `null`: the route does not exist.
   */
  unlink?: { secret: string; run: () => Promise<boolean> } | null;
  /**
   * Lets the hub manage the apps connected to this line, behind the same
   * `Authorization: Bearer <secret>`: list, make and revoke app keys, and answer the OAuth
   * sign-ins waiting on the hub page (`requests`, `null` when sign-ins are not sent there).
   * Unset or `null`: none of the routes exist.
   */
  apps?: { secret: string; keys: AppKeys; requests: OAuthRequests | null } | null;
};

const MAX_INTERNAL_BODY_BYTES = 2048;

/** A small JSON object posted by the hub, or `null` when it is too long or not an object. */
async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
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

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

/**
 * The hub's routes for connected apps. Every one answers an empty 401 to anything but the
 * hub's secret, compared in constant time, before it reads the body.
 */
function appRoutes(
  apps: { secret: string; keys: AppKeys; requests: OAuthRequests | null },
  logger: Logger,
): Route[] {
  const guarded =
    (handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>) =>
    async (req: http.IncomingMessage, res: http.ServerResponse) => {
      if (!isBearerOf(req.headers.authorization, apps.secret)) {
        res.writeHead(401);
        res.end();
        return;
      }
      await handler(req, res);
    };
  const idOf = (body: Record<string, unknown> | null) =>
    typeof body?.id === "string" ? body.id : "";
  const { keys, requests } = apps;

  const routes: Route[] = [
    {
      method: "GET",
      path: "/internal/app-keys",
      handler: guarded(async (_req, res) => json(res, 200, { keys: keys.list() })),
    },
    {
      method: "POST",
      path: "/internal/app-keys",
      handler: guarded(async (req, res) => {
        const body = await readJson(req);
        const name = typeof body?.name === "string" ? body.name : "";
        if (name.trim() === "") return json(res, 400, { error: "name" });
        const made = keys.create(name);
        if (!made) return json(res, 409, { error: "full" });
        logger.info({ id: made.info.id, name: made.info.name }, "the hub made an app key");
        json(res, 201, { ...made.info, key: made.key });
      }),
    },
    {
      method: "POST",
      path: "/internal/app-keys/revoke",
      handler: guarded(async (req, res) => {
        const id = idOf(await readJson(req));
        const revoked = keys.revoke(id);
        if (revoked) logger.info({ id }, "the hub revoked an app key");
        json(res, revoked ? 200 : 404, { revoked });
      }),
    },
  ];
  if (!requests) return routes;

  return [
    ...routes,
    {
      method: "GET",
      path: "/internal/oauth-request",
      handler: guarded(async (req, res) => {
        const id = new URL(req.url ?? "/", "http://status").searchParams.get("id") ?? "";
        const request = requests.describe(id);
        json(res, request ? 200 : 404, request ?? { error: "unknown" });
      }),
    },
    {
      method: "POST",
      path: "/internal/oauth-request/approve",
      handler: guarded(async (req, res) => {
        const answer = requests.approve(idOf(await readJson(req)));
        if ("error" in answer) return json(res, answer.error === "full" ? 409 : 404, answer);
        logger.info("the hub approved an app's sign-in");
        json(res, 200, answer);
      }),
    },
    {
      method: "POST",
      path: "/internal/oauth-request/deny",
      handler: guarded(async (req, res) => {
        const answer = requests.deny(idOf(await readJson(req)));
        json(res, answer ? 200 : 404, answer ?? { error: "unknown" });
      }),
    },
  ];
}

/**
 * The `/health` keys that name the line. `phone_last4` is `undefined` when no number is known,
 * and `JSON.stringify` drops an `undefined` value, so the key is then absent from the body.
 */
function lineFields(identity: InstanceIdentity, pairedUserId: string | null | undefined) {
  return { instance: { ...identity }, phone_last4: phoneLast4(pairedUserId) };
}

/**
 * `POST /internal/unlink`. The router's own `auth: "bearer"` compares with `===` and answers
 * with text, so the check is done here: constant time, and a refusal is an empty 401 that
 * never reaches the use case.
 */
function unlinkRoute(
  unlink: { secret: string; run: () => Promise<boolean> },
  logger: Logger,
): Route {
  return {
    method: "POST",
    path: "/internal/unlink",
    handler: async (req, res) => {
      if (!isBearerOf(req.headers.authorization, unlink.secret)) {
        res.writeHead(401);
        res.end();
        return;
      }
      const json = { "content-type": "application/json; charset=utf-8" };
      try {
        const unlinked = await unlink.run();
        logger.info({ unlinked }, "the hub unlinked this number");
        res.writeHead(200, json);
        res.end(JSON.stringify({ unlinked }));
      } catch (err) {
        logger.error({ err }, "the hub asked to unlink this number and it failed");
        res.writeHead(502, json);
        res.end(JSON.stringify({ unlinked: false }));
      }
    },
  };
}

export function createQrServer(
  logger: Logger,
  getState: () => ConnectionState,
  options: QrServerOptions = {},
): Server {
  const now = options.now ?? (() => Date.now());
  const graceS = options.disconnectedGraceS ?? readGraceSeconds();
  const identity = options.identity ?? null;

  /**
   * When the socket was last observed in a clock-resetting status. Sampled on
   * each `/health` request — the endpoint Docker polls every 30s — rather than
   * pushed from the connection hooks, because `connectionState` is an object
   * owned and mutated by baileys-client, so there is no transition callback to
   * hang a timestamp off. Sampling makes the reported downtime lag reality by
   * at most one poll interval, and it lags in the safe direction: the last
   * *observed* good moment is never later than the real one.
   */
  let lastLiveAt = now();

  const routes: Route[] = [
    {
      method: "GET",
      path: "/health",
      handler: async (_req, res) => {
        const state = getState();
        if (CLOCK_RESETTING_STATUSES.has(state.status)) lastLiveAt = now();

        const disconnectedForS = Math.max(0, Math.floor((now() - lastLiveAt) / 1000));
        const wedged = graceS > 0 && disconnectedForS > graceS;

        const body = JSON.stringify({
          // `status` stays the WhatsApp connection status — the deploy runbook
          // and existing tests read it. The ok/degraded verdict is `health`.
          status: state.status,
          health: LIVE_STATUSES.has(state.status) ? "ok" : "degraded",
          user: state.user,
          syncProgress: state.syncProgress,
          disconnected_for_s: disconnectedForS,
          grace_s: graceS,
          ...(options.apps ? { apps_available: true } : {}),
          // Public endpoint: the line's name, and the LAST FOUR digits of its number, never more.
          ...(identity ? lineFields(identity, options.pairedUserId?.()) : {}),
        });
        // Informational only: 503 flags a wedged socket to humans and external
        // monitors. It does NOT restart anything — plain Docker never restarts an
        // unhealthy container, and Traefik drops unhealthy containers from its
        // routes (2026-11-13: 63h of 404s on the MCP and QR URLs). The Docker
        // healthcheck therefore probes /live; the in-process watchdog
        // (connection-watchdog.ts) is what exits and lets `restart:
        // unless-stopped` bring the container back.
        res.writeHead(wedged ? 503 : 200, {
          "content-type": "application/json; charset=utf-8",
        });
        res.end(body);
      },
    },
    {
      // Process liveness for the Docker healthcheck: 200 whenever this HTTP
      // server answers, whatever the WhatsApp socket is doing. Keeping the
      // container "healthy" keeps Traefik routing to it, so the QR page stays
      // reachable exactly when a disconnect needs it.
      method: "GET",
      path: "/live",
      handler: async (_req, res) => {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ live: true }));
      },
    },
    {
      method: "GET",
      path: "/qr.png",
      handler: async (_req, res) => {
        const state = getState();
        if (state.status !== "qr_pending" || !state.qrCode) {
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("no QR pending");
          return;
        }
        const png = await QRCode.toBuffer(state.qrCode, {
          errorCorrectionLevel: "M",
          width: 512,
          margin: 2,
        });
        res.writeHead(200, {
          "content-type": "image/png",
          "cache-control": "no-store",
        });
        res.end(png);
      },
    },
    ...(options.unlink ? [unlinkRoute(options.unlink, logger)] : []),
    ...(options.apps ? appRoutes(options.apps, logger) : []),
  ];

  return http.createServer(createRouter(routes, { logger }));
}
