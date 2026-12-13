import { createHash } from "node:crypto";
import { FastMCP } from "fastmcp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOAuthConnector } from "../oauth.ts";

const ISSUER = "https://wa.example.com/pessoal";
const RESOURCE = "/.well-known/oauth-protected-resource/pessoal/mcp";
const SERVER = "/.well-known/oauth-authorization-server/pessoal";
const RESOURCE_ALIAS = "/pessoal/.well-known/oauth-protected-resource";
const SERVER_ALIAS = "/pessoal/.well-known/oauth-authorization-server";
const AUTHORIZE = "/pessoal/oauth/authorize";
const REGISTER = "/pessoal/oauth/register";
const TOKEN = "/pessoal/oauth/token";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const OTHER_CALLBACK = "https://claude.com/api/mcp/auth_callback";
const LINE_TOKEN = "a linha+key & more";
const VERIFIER = "v".repeat(43);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const STATE = "a state with + &";

function start(
  env: NodeJS.ProcessEnv = { OAUTH_ISSUER_URL: ISSUER },
  token: string | null = LINE_TOKEN,
) {
  const server = new FastMCP({ name: "oauth-test", version: "1.0.0" });
  const app = server.getApp();
  createOAuthConnector(token ?? undefined, env)?.mount(app);
  return app;
}

type App = ReturnType<typeof start>;

async function register(app: App, ...redirectUris: string[]): Promise<Response> {
  return app.request(REGISTER, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: redirectUris }),
  });
}

async function registerClaude(app: App): Promise<string> {
  const res = await register(app, CALLBACK);
  expect(res.status).toBe(201);
  return (await res.json()).client_id;
}

function authorizeUrl(clientId: string, overrides: Record<string, string> = {}): string {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge_method: "S256",
    code_challenge: CHALLENGE,
    state: STATE,
    ...overrides,
  });
  return `${AUTHORIZE}?${query}`;
}

function form(fields: Record<string, string>): RequestInit {
  return { method: "POST", body: new URLSearchParams(fields) };
}

async function issueCode(app: App, clientId: string): Promise<string> {
  const res = await app.request(authorizeUrl(clientId), form({ access_key: LINE_TOKEN }));
  expect(res.status).toBe(302);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const redirect = new URL(res.headers.get("location") ?? "");
  expect(redirect.origin + redirect.pathname).toBe(CALLBACK);
  expect(redirect.searchParams.get("state")).toBe(STATE);
  const code = redirect.searchParams.get("code") ?? "";
  expect(code).not.toBe("");
  return code;
}

async function redeem(app: App, clientId: string, code: string, overrides = {}) {
  return app.request(
    TOKEN,
    form({
      grant_type: "authorization_code",
      client_id: clientId,
      redirect_uri: CALLBACK,
      code,
      code_verifier: VERIFIER,
      ...overrides,
    }),
  );
}

describe("the line's OAuth connector", () => {
  afterEach(() => vi.restoreAllMocks());

  it("metadata documents point at the line's endpoints", async () => {
    const resource = {
      resource: `${ISSUER}/mcp`,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ["header"],
    };
    const server = {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/oauth/authorize`,
      token_endpoint: `${ISSUER}/oauth/token`,
      registration_endpoint: `${ISSUER}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    };
    const app = start();
    for (const [path, document] of [
      [RESOURCE, resource],
      [SERVER, server],
      [RESOURCE_ALIAS, resource],
      [SERVER_ALIAS, server],
    ] as const) {
      const res = await app.request(path);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(document);
    }
  });

  it("register refuses a redirect outside the allowlist", async () => {
    const app = start();
    for (const redirectUris of [[], ["https://evil.example/cb"], [CALLBACK, `${CALLBACK}/`]]) {
      const res = await register(app, ...redirectUris);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_redirect_uri" });
    }
    const res = await register(app, CALLBACK);
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      client_id: expect.any(String),
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
    });
    expect((await register(app, OTHER_CALLBACK)).status).toBe(201);
  });

  it("limits registration bodies to 16 KiB", async () => {
    const app = start();
    const body = JSON.stringify({ redirect_uris: [CALLBACK] }).padEnd(16 * 1024);
    const send = (content: string) =>
      app.request(REGISTER, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: content,
      });
    expect((await send(body)).status).toBe(201);
    expect((await send(`${body} `)).status).toBe(400);
  });

  it.each([
    "http://wa.example.com/pessoal",
    "https://wa.example.com/pessoal/mcp",
    "https://user@wa.example.com/pessoal",
  ])("refuses invalid issuer %s", (OAUTH_ISSUER_URL) => {
    expect(() => start({ OAUTH_ISSUER_URL })).toThrow("OAUTH_ISSUER_URL");
  });

  it.each([
    "http://claude.ai/api/mcp/auth_callback",
    "https://user@claude.ai/api/mcp/auth_callback",
    "https://user:pw@claude.ai/api/mcp/auth_callback",
    "https://claude.ai/api/mcp/auth_callback#fragment",
  ])("refuses invalid callback %s", (OAUTH_REDIRECT_URIS) => {
    expect(() => start({ OAUTH_ISSUER_URL: ISSUER, OAUTH_REDIRECT_URIS })).toThrow(
      "OAUTH_REDIRECT_URIS",
    );
  });

  it("uses the configured redirect allowlist", async () => {
    const app = start({ OAUTH_ISSUER_URL: ISSUER, OAUTH_REDIRECT_URIS: `  ${OTHER_CALLBACK}  ` });
    expect((await register(app, CALLBACK)).status).toBe(400);
    expect((await register(app, OTHER_CALLBACK)).status).toBe(201);
  });

  it("client_id survives a restart", async () => {
    const clientId = await registerClaude(start());
    const res = await start().request(authorizeUrl(clientId));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toContain("Chave de acesso desta linha / This line's access key");
  });

  it("rejects a client from another issuer, a rotated line key or a changed allowlist", async () => {
    const clientId = await registerClaude(start());
    const otherIssuer = "https://wa.example.com/empresa";
    const otherLine = start({ OAUTH_ISSUER_URL: otherIssuer });
    const rotated = start({ OAUTH_ISSUER_URL: ISSUER }, "different-key");
    const narrowed = start({ OAUTH_ISSUER_URL: ISSUER, OAUTH_REDIRECT_URIS: OTHER_CALLBACK });
    const target = authorizeUrl(clientId);
    const refused = await Promise.all([
      otherLine.request(target.replace(AUTHORIZE, "/empresa/oauth/authorize")),
      rotated.request(target),
      narrowed.request(target),
    ]);
    for (const res of refused) {
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    }
  });

  it("wrong access key gets the form again, never a redirect", async () => {
    const app = start();
    const clientId = await registerClaude(app);
    const wrongKey = "must-never-be-echoed";
    const res = await app.request(authorizeUrl(clientId), form({ access_key: wrongKey }));
    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.text();
    expect(body).toContain("Incorrect access key");
    expect(body).toContain('type="password"');
    expect(body).not.toContain(wrongKey);
  });

  it("full flow returns the line token", async () => {
    const app = start();
    const clientId = await registerClaude(app);
    const res = await redeem(app, clientId, await issueCode(app, clientId));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ access_token: LINE_TOKEN, token_type: "Bearer" });
  });

  it("a code works once and only with its verifier", async () => {
    const app = start();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const clientId = await registerClaude(app);
    const otherId = await registerClaude(app);
    const code = await issueCode(app, clientId);

    for (const mismatch of [
      { code_verifier: "w".repeat(43) },
      { client_id: otherId },
      { redirect_uri: OTHER_CALLBACK },
      { grant_type: "refresh_token" },
    ]) {
      const res = await redeem(app, clientId, code, mismatch);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_grant" });
    }
    expect((await redeem(app, clientId, code)).status).toBe(200);
    const replay = await redeem(app, clientId, code);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toEqual({ error: "invalid_grant" });

    const justInTime = await issueCode(app, clientId);
    const expired = await issueCode(app, clientId);
    clock.mockReturnValue(now + 10 * 60 * 1000 - 1);
    expect((await redeem(app, clientId, justInTime)).status).toBe(200);
    for (const elapsed of [10 * 60 * 1000, 10 * 60 * 1000 + 1]) {
      clock.mockReturnValue(now + elapsed);
      const stale = await redeem(app, clientId, expired);
      expect(stale.status).toBe(400);
      expect(await stale.json()).toEqual({ error: "invalid_grant" });
    }
  });

  it("authorize refuses an unregistered redirect_uri", async () => {
    const app = start();
    const clientId = await registerClaude(app);
    for (const redirect_uri of [OTHER_CALLBACK, "https://evil.example/cb"]) {
      const target = authorizeUrl(clientId, { redirect_uri });
      for (const init of [undefined, form({ access_key: LINE_TOKEN })]) {
        const res = await app.request(target, init);
        expect(res.status).toBe(400);
        expect(res.headers.get("location")).toBeNull();
      }
    }
  });

  it.each([
    ["client_id", "forged"],
    ["response_type", "token"],
    ["code_challenge_method", "plain"],
    ["code_challenge", ""],
    ["code_challenge", "not-an-s256-challenge"],
  ])("authorize refuses %s=%j", async (name, value) => {
    const app = start();
    const res = await app.request(authorizeUrl(await registerClaude(app), { [name]: value }));
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.text()).not.toContain("<form");
  });

  it("does not enable an OAuth connector on a line without an access key", async () => {
    const app = start({ OAUTH_ISSUER_URL: ISSUER }, null);
    expect((await app.request(RESOURCE)).status).toBe(404);
    expect((await register(app, CALLBACK)).status).toBe(404);
  });

  it("without the issuer env nothing new is served", async () => {
    const app = start({});
    for (const path of [RESOURCE, SERVER, RESOURCE_ALIAS, SERVER_ALIAS, AUTHORIZE]) {
      expect((await app.request(path)).status).toBe(404);
    }
    for (const path of [AUTHORIZE, REGISTER, TOKEN]) {
      expect((await app.request(path, form({}))).status).toBe(404);
    }
  });
});
