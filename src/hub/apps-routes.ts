import type { IncomingMessage, ServerResponse } from "node:http";
import type { Logger } from "pino";
import type { SendNtfy } from "../ntfy.ts";
import type { AppsClient } from "./apps.ts";
import {
  type AppsPageOptions,
  type ConsentPageOptions,
  renderAppsPage,
  renderConsentPage,
  renderMessagePage,
  renderNewKeyPage,
  renderReturnPage,
} from "./apps-page.ts";
import type { PinGate } from "./auth.ts";
import { clientAddress, notFound, readForm, send, sendHtml } from "./http.ts";
import type { Strings } from "./strings.ts";

/** An OAuth request id as the instances make them: 32 random bytes, base64url. */
const REQUEST_ID = /^[A-Za-z0-9_-]{43}$/;
/** A key id as the instances make them. */
const KEY_ID = /^[0-9a-f]{12}$/;

/** `template` with `{label}` filled in. */
function fill(template: string, label: string): string {
  return template.split("{label}").join(label);
}

export interface AppsRoutesOptions {
  client: AppsClient;
  gate: PinGate;
  logger: Logger;
  publicUrl: string;
  sendNtfy: SendNtfy;
  t: Strings;
}

export interface AppsRoutes {
  /** `/_hub/apps/<label>`: needs a session; the caller checks it and the label. */
  apps(req: IncomingMessage, res: ServerResponse, nonce: string, label: string): Promise<void>;
  /** `/_hub/connect/<label>`: needs no session; the caller checks the label. */
  connect(req: IncomingMessage, res: ServerResponse, nonce: string, label: string): Promise<void>;
}

export function createAppsRoutes(options: AppsRoutesOptions): AppsRoutes {
  const { client, gate, logger, publicUrl, sendNtfy, t } = options;

  /** Whether a posted form came from a page of this hub: a browser's Origin, when it sends one. */
  function sameOrigin(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    return origin === undefined || origin === publicUrl;
  }

  function sendAppsPage(
    req: IncomingMessage,
    res: ServerResponse,
    nonce: string,
    label: string,
    keys: AppsPageOptions["keys"],
    status = 200,
    error: AppsPageOptions["error"] = null,
  ): void {
    const csrf = gate.csrfToken(req.headers.cookie, label, "apps") ?? "";
    sendHtml(res, status, nonce, renderAppsPage({ nonce, label, keys, csrf, error, t }));
  }

  function sendAppsFailed(res: ServerResponse, nonce: string, label: string): void {
    sendHtml(
      res,
      502,
      nonce,
      renderMessagePage({
        nonce,
        title: fill(t.apps.title, label),
        sentence: fill(t.apps.failed, label),
        back: { href: "/", text: t.apps.home },
        status: "error",
        t,
      }),
    );
  }

  /**
   * A number's connected apps. Needs a session. A post makes or revokes a key, and runs only
   * with the page's own token and Origin; the new key is shown once, on the answer to the post.
   */
  async function appsRoute(
    req: IncomingMessage,
    res: ServerResponse,
    nonce: string,
    client: AppsClient,
    label: string,
  ): Promise<void> {
    if (req.method === "POST") {
      const form = await readForm(req, res);
      if (form === null) return;
      if (
        !gate.csrfMatches(req.headers.cookie, label, form.get("csrf") ?? "", "apps") ||
        !sameOrigin(req)
      ) {
        const keys = (await client.list(label)) ?? [];
        return sendAppsPage(req, res, nonce, label, keys, 403, "expired");
      }
      const action = form.get("do");
      if (action === "create") {
        const name = (form.get("name") ?? "").trim();
        if (name === "") {
          const keys = (await client.list(label)) ?? [];
          return sendAppsPage(req, res, nonce, label, keys);
        }
        const made = await client.create(label, name);
        if (made === null) return sendAppsFailed(res, nonce, label);
        if (made === "full") {
          const keys = (await client.list(label)) ?? [];
          return sendAppsPage(req, res, nonce, label, keys, 409, "full");
        }
        logger.info({ label }, "hub made an app key");
        sendHtml(
          res,
          200,
          nonce,
          renderNewKeyPage({ nonce, label, name: made.name, key: made.key, publicUrl, t }),
        );
        return;
      }
      if (action === "revoke") {
        const id = form.get("id") ?? "";
        if (!KEY_ID.test(id)) return notFound(res);
        if (!(await client.revoke(label, id))) return sendAppsFailed(res, nonce, label);
        logger.info({ label }, "hub revoked an app key");
        send(res, 303, { location: `/_hub/apps/${label}` }, "");
        return;
      }
      return notFound(res);
    }
    if (req.method !== "GET") return notFound(res);
    const keys = await client.list(label);
    if (keys === null) return sendAppsFailed(res, nonce, label);
    sendAppsPage(req, res, nonce, label, keys);
  }

  function sendConsent(
    res: ServerResponse,
    nonce: string,
    page: Omit<ConsentPageOptions, "nonce" | "token" | "t">,
    status = 200,
    extra?: Record<string, string>,
  ): void {
    const token = gate.formToken(`connect:${page.label}:${page.request}`);
    sendHtml(res, status, nonce, renderConsentPage({ ...page, nonce, token, t }), extra);
  }

  function sendUnknownRequest(res: ServerResponse, nonce: string): void {
    sendHtml(
      res,
      404,
      nonce,
      renderMessagePage({
        nonce,
        title: t.consent.unknownTitle,
        sentence: t.consent.unknown,
        t,
      }),
    );
  }

  /**
   * An app asked to connect (OAuth): the instance sent the browser here. No session needed:
   * the PIN typed on this page is the consent, counted like a login. "Don't allow" needs no PIN.
   */
  async function connectRoute(
    req: IncomingMessage,
    res: ServerResponse,
    nonce: string,
    client: AppsClient,
    label: string,
  ): Promise<void> {
    if (req.method === "GET") {
      const request = new URL(req.url ?? "/", "http://hub").searchParams.get("request") ?? "";
      if (!REQUEST_ID.test(request)) return sendUnknownRequest(res, nonce);
      const asking = await client.describe(label, request);
      if (asking === null) return sendUnknownRequest(res, nonce);
      return sendConsent(res, nonce, { label, app: asking.app, request });
    }
    if (req.method !== "POST") return notFound(res);

    const form = await readForm(req, res);
    if (form === null) return;
    const request = form.get("request") ?? "";
    if (
      !REQUEST_ID.test(request) ||
      !gate.formTokenMatches(`connect:${label}:${request}`, form.get("token") ?? "") ||
      !sameOrigin(req)
    ) {
      return sendUnknownRequest(res, nonce);
    }
    const asking = await client.describe(label, request);
    if (asking === null) return sendUnknownRequest(res, nonce);
    const { app } = asking;

    if (form.get("answer") !== "allow") {
      const denied = await client.deny(label, request);
      if (denied === null) return sendUnknownRequest(res, nonce);
      logger.info({ label, app }, "hub: app not allowed");
      sendHtml(
        res,
        200,
        nonce,
        renderReturnPage({ nonce, app, location: denied.location, allowed: false, t }),
      );
      return;
    }

    const result = gate.attempt(
      clientAddress(req.headers, req.socket.remoteAddress),
      form.get("pin") ?? "",
    );
    if (result.outcome === "locked") {
      return sendConsent(res, nonce, { label, app, request, error: "locked" }, 429, {
        "retry-after": String(result.retryAfterS),
      });
    }
    if (result.outcome === "wrong") {
      return sendConsent(res, nonce, { label, app, request, error: "wrongPin" }, 401);
    }
    const approved = await client.approve(label, request);
    if (approved === "full") {
      return sendConsent(res, nonce, { label, app, request, error: "full" }, 409);
    }
    if (approved === null) return sendUnknownRequest(res, nonce);
    logger.info({ label, app }, "hub: app allowed");
    sendNtfy({
      title: "WhatsApp hub: app connected",
      message: `${app} can now read and send WhatsApp messages as ${label}. Revoke it under Connected apps if this was not you.`,
      priority: 4,
    }).catch(() => {});
    sendHtml(
      res,
      200,
      nonce,
      renderReturnPage({ nonce, app, location: approved.location, allowed: true, t }),
      // The PIN was right: this browser is signed in to the hub too, like after a login.
      { "set-cookie": gate.issueCookie() },
    );
  }

  return {
    apps: (req, res, nonce, label) => appsRoute(req, res, nonce, client, label),
    connect: (req, res, nonce, label) => connectRoute(req, res, nonce, client, label),
  };
}
