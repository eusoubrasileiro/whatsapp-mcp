import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FastMCP } from "fastmcp";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AppKeys, createAppKeys, MAX_APP_KEYS } from "../app-keys.ts";
import { createOAuthConnector, isAcceptableCallback, type OAuthRequests } from "../oauth.ts";

const ISSUER = "https://wa.example.com/pessoal";
const AUTHORIZE = "/pessoal/oauth/authorize";
const REGISTER = "/pessoal/oauth/register";
const TOKEN = "/pessoal/oauth/token";
const LINE_TOKEN = "the line's own token";
const META_CALLBACK = "https://agent.meta.ai/oauth/callback";
const LOOPBACK_CALLBACK = "http://127.0.0.1:33418/callback";
const VERIFIER = "v".repeat(43);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

let dir: string;
let appKeys: AppKeys;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "oauth-hub-"));
  appKeys = createAppKeys({ file: path.join(dir, "app-keys.json") });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function start(env: NodeJS.ProcessEnv = { OAUTH_ISSUER_URL: ISSUER }) {
  const server = new FastMCP({ name: "oauth-hub-test", version: "1.0.0" });
  const app = server.getApp();
  const connector = createOAuthConnector(LINE_TOKEN, env, { appKeys, hubApproval: true });
  connector?.mount(app);
  return { app, requests: connector?.requests as OAuthRequests };
}

type App = ReturnType<typeof start>["app"];

/** Dynamic client registration, as an app does it first. */
const register = (app: App, ...redirect_uris: string[]): Promise<Response> =>
  Promise.resolve(
    app.request(REGISTER, {
      body: JSON.stringify({ redirect_uris }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }),
  );

async function clientFor(app: App, callback: string): Promise<string> {
  const res = await register(app, callback);
  expect(res.status).toBe(201);
  return (await res.json()).client_id;
}

/** Starts a sign-in as the app would, and returns the hub request id it was parked under. */
async function ask(app: App, clientId: string, callback: string): Promise<string> {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: callback,
    code_challenge_method: "S256",
    code_challenge: CHALLENGE,
    state: "s1",
  });
  const res = await app.request(`${AUTHORIZE}?${query}`);
  expect(res.status).toBe(302);
  const hub = new URL(res.headers.get("location") ?? "");
  expect(hub.origin + hub.pathname).toBe("https://wa.example.com/_hub/connect/pessoal");
  const id = hub.searchParams.get("request") ?? "";
  expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/);
  return id;
}

function redeem(app: App, clientId: string, callback: string, code: string) {
  return app.request(TOKEN, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      redirect_uri: callback,
      code,
      code_verifier: VERIFIER,
    }),
  });
}

describe("connecting an app through the hub", () => {
  it("parks the sign-in, and on Allow gives the app a key of its own, never the line's token", async () => {
    const { app, requests } = start();
    const clientId = await clientFor(app, META_CALLBACK);
    const id = await ask(app, clientId, META_CALLBACK);

    expect(requests.describe(id)).toEqual({ app: "agent.meta.ai" });
    const approved = requests.approve(id);
    if (!("location" in approved)) throw new Error("not approved");
    const back = new URL(approved.location);
    expect(back.origin + back.pathname).toBe(META_CALLBACK);
    expect(back.searchParams.get("state")).toBe("s1");

    const res = await redeem(app, clientId, META_CALLBACK, back.searchParams.get("code") ?? "");
    expect(res.status).toBe(200);
    const { access_token } = await res.json();
    expect(access_token).not.toBe(LINE_TOKEN);
    expect(appKeys.verify(access_token)).toBe(true);
    expect(appKeys.list().map((k) => k.name)).toEqual(["agent.meta.ai"]);

    expect(requests.describe(id)).toBeNull(); // answered once
    expect(requests.approve(id)).toEqual({ error: "unknown" });
  });

  it("on Don't allow sends the app back with access_denied and makes no key", async () => {
    const { app, requests } = start();
    const clientId = await clientFor(app, LOOPBACK_CALLBACK);
    const id = await ask(app, clientId, LOOPBACK_CALLBACK);

    const denied = requests.deny(id);
    const back = new URL(denied?.location ?? "");
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("s1");
    expect(back.searchParams.get("code")).toBeNull();
    expect(appKeys.list()).toEqual([]);
    expect(requests.deny(id)).toBeNull();
  });

  it("no longer takes the line's token on the sign-in page", async () => {
    const { app } = start();
    const clientId = await clientFor(app, META_CALLBACK);
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: META_CALLBACK,
      code_challenge_method: "S256",
      code_challenge: CHALLENGE,
    });
    const res = await app.request(`${AUTHORIZE}?${query}`, {
      method: "POST",
      body: new URLSearchParams({ access_key: LINE_TOKEN }),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });

  it("refuses to approve when the line already holds the most keys", async () => {
    const { app, requests } = start();
    for (let i = 0; i < MAX_APP_KEYS; i++) appKeys.create(`app ${i}`);
    const clientId = await clientFor(app, META_CALLBACK);
    const id = await ask(app, clientId, META_CALLBACK);
    expect(requests.approve(id)).toEqual({ error: "full" });
    expect(requests.describe(id)).toEqual({ app: "agent.meta.ai" }); // still waiting
  });

  it("registers any https callback, or plain http on this machine, and nothing else", async () => {
    const { app } = start();
    for (const ok of [META_CALLBACK, LOOPBACK_CALLBACK, "http://localhost:8080/cb"]) {
      expect((await register(app, ok)).status).toBe(201);
    }
    for (const bad of [
      "http://evil.example.com/cb",
      "https://user:pass@example.com/cb",
      "https://example.com/cb#frag",
      "javascript:alert(1)",
      "cursor://callback",
      `https://example.com/${"a".repeat(600)}`,
    ]) {
      expect((await register(app, bad)).status).toBe(400);
    }
    const six = Array.from({ length: 6 }, (_, i) => `https://example.com/${i}`);
    expect((await register(app, ...six)).status).toBe(400);
  });

  it("still holds to OAUTH_REDIRECT_URIS when the owner set one", async () => {
    const { app } = start({ OAUTH_ISSUER_URL: ISSUER, OAUTH_REDIRECT_URIS: META_CALLBACK });
    expect((await register(app, META_CALLBACK)).status).toBe(201);
    expect((await register(app, "https://other.example.com/cb")).status).toBe(400);
  });

  it("isAcceptableCallback agrees with registration", () => {
    expect(isAcceptableCallback("https://chatgpt.com/connector_platform_oauth_redirect")).toBe(
      true,
    );
    expect(isAcceptableCallback("http://[::1]:5000/cb")).toBe(true);
    expect(isAcceptableCallback("http://192.168.0.2/cb")).toBe(false);
    expect(isAcceptableCallback("not a url")).toBe(false);
  });
});

describe("without the hub", () => {
  it("keeps the old sign-in page and the claude.ai allowlist", async () => {
    const server = new FastMCP({ name: "oauth-hub-test", version: "1.0.0" });
    const app = server.getApp();
    const connector = createOAuthConnector(LINE_TOKEN, { OAUTH_ISSUER_URL: ISSUER }, { appKeys });
    connector?.mount(app);
    expect(connector?.requests).toBeNull();
    expect((await register(app, META_CALLBACK)).status).toBe(400);
  });
});
