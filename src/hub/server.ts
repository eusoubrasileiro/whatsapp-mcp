import { randomBytes } from "node:crypto";
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import type { Logger } from "pino";
import type { SendNtfy } from "../ntfy.ts";
import type { AppsClient } from "./apps.ts";
import { createAppsRoutes } from "./apps-routes.ts";
import type { PinGate } from "./auth.ts";
import { factsView } from "./facts.ts";
import { clientAddress, notFound, pathOf, readForm, send, sendHtml } from "./http.ts";
import type { MediaClient } from "./media-client.ts";
import { createMediaRoutes } from "./media-routes.ts";
import {
  mcpUrl,
  renderHubPage,
  renderLockedPage,
  renderPinForm,
  renderUnlinkPage,
  renderUnlinkResult,
  type UnlinkError,
} from "./page.ts";
import type { InstanceView, Poller } from "./poller.ts";
import { en, type Strings } from "./strings.ts";
import type { Unlinker } from "./unlink.ts";

/** The only paths a login may send a visitor back to: one lower-case segment, `/`, or an apps page. */
const SAFE_NEXT = /^\/(?:[a-z0-9-]*|_hub\/apps\/[a-z0-9-]+)$/;
const LABEL_PATH = /^\/[a-z0-9-]+$/;
const QR_PATH = /^\/_hub\/qr\/([a-z0-9-]+)\.png$/;
const UNLINK_PATH = /^\/_hub\/unlink\/([a-z0-9-]+)$/;
const APPS_PATH = /^\/_hub\/apps\/([a-z0-9-]+)$/;
const CONNECT_PATH = /^\/_hub\/connect\/([a-z0-9-]+)$/;
const MEDIA_LIST_PATH = /^\/_hub\/media\/([a-z0-9-]+)\.json$/;
const MEDIA_SWITCH_PATH = /^\/_hub\/media\/([a-z0-9-]+)$/;
const MEDIA_DELETE_PATH = /^\/_hub\/media\/([a-z0-9-]+)\/delete$/;

export interface HubListenerOptions {
  /** The cache the page is built from. Handlers never reach an instance themselves. */
  poller: Pick<Poller, "views" | "qrPng">;
  gate: PinGate;
  logger: Logger;
  /** The hub's own public origin, without a trailing slash. The MCP addresses are built from it. */
  publicUrl: string;
  /**
   * Asks an instance to unlink its number. Without it (`null` or unset) the action does not
   * exist: no button, and `/_hub/unlink/<label>` is a 404.
   */
  unlink?: Unlinker | null;
  /**
   * Lists, makes and revokes a number's app keys, and answers the apps that ask to connect.
   * Without it the connected-apps page and the consent page do not exist (404).
   */
  apps?: AppsClient | null;
  /** What a number saves, and the per-chat switch. Without it neither exists. */
  media?: MediaClient | null;
  /** A push to the owner's phone when an app is allowed. Optional. */
  sendNtfy?: SendNtfy;
  /** The words of every page. Defaults to English. */
  t?: Strings;
}

export function safeNext(path: string | null): string {
  return path !== null && SAFE_NEXT.test(path) ? path : "/";
}

/** True for the machine's own loopback addresses, v4, v6 or v4-mapped. */
export function isLoopbackPeer(remoteAddress: string | undefined): boolean {
  return (
    remoteAddress !== undefined &&
    (remoteAddress === "::1" || /^(::ffff:)?127\.\d+\.\d+\.\d+$/.test(remoteAddress))
  );
}

export function createHubListener(options: HubListenerOptions): RequestListener {
  const { poller, gate, logger, publicUrl } = options;
  const unlink = options.unlink ?? null;
  const t = options.t ?? en;
  const apps = options.apps
    ? createAppsRoutes({
        client: options.apps,
        gate,
        logger,
        publicUrl,
        sendNtfy: options.sendNtfy ?? (async () => {}),
        t,
      })
    : null;

  const media = options.media
    ? createMediaRoutes({ client: options.media, gate, publicUrl })
    : null;

  /** The three media routes, or `null` when `path` is none. */
  function mediaRoute(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
  ): Promise<void> | void | null {
    const list = req.method === "GET" ? MEDIA_LIST_PATH.exec(path) : null;
    const change = req.method === "POST" ? MEDIA_SWITCH_PATH.exec(path) : null;
    const remove = req.method === "POST" ? MEDIA_DELETE_PATH.exec(path) : null;
    const label = (list ?? change ?? remove)?.[1];
    if (label === undefined) return null;
    if (!media || !poller.views().some((view) => view.label === label)) return notFound(res);
    if (list) return media.list(req, res, label);
    return remove ? media.deleteFiles(req, res, label) : media.setSave(req, res, label);
  }

  function statusJson(res: ServerResponse): void {
    const instances = poller
      .views()
      .map(({ apps_available: _apps, media_absent: _absent, facts, ...view }) => ({
        ...view,
        ...(facts ? { facts: factsView(facts, t) } : {}),
        mcp_url: mcpUrl(publicUrl, view.label),
      }));
    const json = JSON.stringify({ instances });
    send(res, 200, { "content-type": "application/json; charset=utf-8" }, json);
  }

  async function login(req: IncomingMessage, res: ServerResponse, nonce: string): Promise<void> {
    const form = await readForm(req, res);
    if (form === null) return;
    const next = safeNext(form.get("next"));
    const result = gate.attempt(
      clientAddress(req.headers, req.socket.remoteAddress),
      form.get("pin") ?? "",
    );
    if (result.outcome === "ok") {
      send(res, 303, { location: next, "set-cookie": gate.issueCookie() }, "");
    } else if (result.outcome === "locked") {
      sendHtml(res, 429, nonce, renderLockedPage({ nonce, t }), {
        "retry-after": String(result.retryAfterS),
      });
    } else {
      sendHtml(res, 401, nonce, renderPinForm({ nonce, next, failed: true, t }));
    }
  }

  function showPage(res: ServerResponse, nonce: string, path: string): void {
    const views = poller.views();
    const asked = path === "/" ? null : path.slice(1);
    const known = asked === null || views.some((view) => view.label === asked);
    sendHtml(
      res,
      known ? 200 : 404,
      nonce,
      renderHubPage({
        nonce,
        views,
        target: asked,
        unknownLabel: known ? null : asked,
        publicUrl,
        canUnlink: unlink !== null,
        canManageApps: apps !== null,
        canShowMedia: media !== null,
        t,
      }),
    );
  }

  /** The confirmation page for `view`, with a fresh token for this session. */
  function sendUnlinkPage(
    req: IncomingMessage,
    res: ServerResponse,
    nonce: string,
    view: InstanceView,
    refusal: { status: number; error: UnlinkError; extra?: Record<string, string> } | null,
  ): void {
    const csrf = gate.csrfToken(req.headers.cookie, view.label) ?? "";
    const html = renderUnlinkPage({ nonce, view, csrf, error: refusal?.error, t });
    sendHtml(res, refusal?.status ?? 200, nonce, html, refusal?.extra);
  }

  /**
   * Unlinking is the one thing here that cannot be undone from the page, so a post runs only when
   * every check holds, in this order: a session; a token and an Origin that prove the form came
   * from this page; an address that is not locked and the right PIN (counted like a login);
   * and the number typed again.
   */
  async function unlinkSubmit(
    req: IncomingMessage,
    res: ServerResponse,
    nonce: string,
    unlinker: Unlinker,
    view: InstanceView,
  ): Promise<void> {
    const form = await readForm(req, res);
    if (form === null) return;
    const refuse = (status: number, error: UnlinkError, extra?: Record<string, string>) =>
      sendUnlinkPage(req, res, nonce, view, { status, error, extra });

    const origin = req.headers.origin;
    if (
      !gate.csrfMatches(req.headers.cookie, view.label, form.get("csrf") ?? "") ||
      (origin !== undefined && origin !== publicUrl)
    ) {
      return refuse(403, "expired");
    }
    const result = gate.attempt(
      clientAddress(req.headers, req.socket.remoteAddress),
      form.get("pin") ?? "",
    );
    if (result.outcome === "locked") {
      return refuse(429, "locked", { "retry-after": String(result.retryAfterS) });
    }
    if (result.outcome === "wrong") return refuse(401, "wrongPin");
    if (form.get("label") !== view.label) return refuse(400, "wrongLabel");

    const outcome = await unlinker.run(view.label);
    logger.info({ label: view.label, outcome }, "hub unlink");
    sendHtml(
      res,
      outcome === "failed" ? 502 : 200,
      nonce,
      renderUnlinkResult({ nonce, label: view.label, outcome, t }),
    );
  }

  async function unlinkRoute(
    req: IncomingMessage,
    res: ServerResponse,
    nonce: string,
    label: string,
  ): Promise<void> {
    const view = poller.views().find((candidate) => candidate.label === label);
    if (!unlink || !view) return notFound(res);
    if (req.method === "POST") return unlinkSubmit(req, res, nonce, unlink, view);
    if (req.method === "GET") return sendUnlinkPage(req, res, nonce, view, null);
    notFound(res);
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const nonce = randomBytes(16).toString("base64");
    const method = req.method ?? "GET";
    const path = pathOf(req.url ?? "/");

    if (method === "GET") {
      // The Docker healthcheck, and only from inside the container: never through the proxy.
      const direct = req.headers["x-forwarded-for"] === undefined;
      if (path === "/live" && direct && isLoopbackPeer(req.socket.remoteAddress)) {
        send(res, 200, { "content-type": "application/json; charset=utf-8" }, '{"live":true}');
        return;
      }
      // MCP clients probe these; they must not be answered with a page.
      if (path === "/favicon.ico" || path.startsWith("/.well-known/")) {
        send(res, 404, {}, "");
        return;
      }
    }
    if (method === "POST" && path === "/_hub/login") return login(req, res, nonce);

    const connectTarget = CONNECT_PATH.exec(path);
    if (connectTarget) {
      const label = connectTarget[1];
      if (!apps || !poller.views().some((view) => view.label === label)) return notFound(res);
      return apps.connect(req, res, nonce, label);
    }

    if (!gate.hasSession(req.headers.cookie)) {
      sendHtml(res, 401, nonce, renderPinForm({ nonce, next: safeNext(path), failed: false, t }));
      return;
    }
    const unlinkTarget = UNLINK_PATH.exec(path);
    if (unlinkTarget) return unlinkRoute(req, res, nonce, unlinkTarget[1]);
    const appsTarget = APPS_PATH.exec(path);
    if (appsTarget) {
      const label = appsTarget[1];
      if (!apps || !poller.views().some((view) => view.label === label && view.apps_available)) {
        return notFound(res);
      }
      return apps.apps(req, res, nonce, label);
    }
    const answered = mediaRoute(req, res, path);
    if (answered !== null) return answered;
    if (method !== "GET") return notFound(res);

    if (path === "/_hub/status.json") return statusJson(res);
    const qr = QR_PATH.exec(path);
    if (qr) {
      const png = poller.qrPng(qr[1]);
      if (png) send(res, 200, { "content-type": "image/png" }, png);
      else notFound(res);
      return;
    }
    if (path === "/" || LABEL_PATH.test(path)) return showPage(res, nonce, path);
    notFound(res);
  }

  return async (req, res) => {
    try {
      await route(req, res);
    } catch (err) {
      logger.error({ err, method: req.method }, "hub request failed");
      if (!res.headersSent)
        send(res, 500, { "content-type": "text/plain; charset=utf-8" }, "internal error");
      else res.end();
    }
  };
}
