import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastMCP } from "fastmcp";
import { type AppKeys, MAX_APP_KEYS } from "./app-keys.ts";

const DEFAULT_REDIRECT_URIS =
  "https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback";
const CODE_LIFETIME_MS = 10 * 60 * 1000;
const MAX_BODY_BYTES = 16 * 1024;
/** How long a sign-in waits on the hub page for the person's answer. */
const REQUEST_LIFETIME_MS = 10 * 60 * 1000;
/** The most sign-ins waiting at once; the oldest is dropped past it. */
const MAX_PENDING_REQUESTS = 100;
const MAX_REDIRECT_URIS = 5;
const MAX_REDIRECT_URI_LENGTH = 512;

type HttpApp = ReturnType<FastMCP["getApp"]>;

interface Grant {
  clientId: string;
  redirectUri: string;
  challenge: string;
}

interface Code extends Grant {
  expiresAt: number;
  /** Set when the person approved on the hub: the app the new key is named after. */
  app?: string;
}

interface PendingRequest {
  grant: Grant;
  state: string | null;
  app: string;
  expiresAt: number;
}

/**
 * The sign-ins waiting for the person's answer on the hub page. The hub reaches these through the
 * status port's internal routes, behind `HUB_INSTANCE_SECRET` (`qr-server.ts`).
 */
export interface OAuthRequests {
  /** The app asking (the host of its callback), or `null` for an unknown or expired request. */
  describe(id: string): { app: string } | null;
  /** The person said yes: where to send their browser, with a code that becomes a new app key. */
  approve(id: string): { location: string } | { error: "unknown" | "full" };
  /** The person said no: where to send their browser, with `access_denied`. */
  deny(id: string): { location: string } | null;
}

export interface OAuthOptions {
  /** Where the keys handed out at the end of a sign-in are kept. */
  appKeys?: AppKeys;
  /**
   * Send the person to the hub page to approve a sign-in, instead of asking them for the line's
   * token. Needs `appKeys`. Each approved app then gets its own key, never the line's token, and
   * any app may register (any https callback, or one on this computer), because nothing is
   * granted until the person approves it, signed in to the hub, with the app's address shown.
   * `OAUTH_REDIRECT_URIS`, when set, still limits which callbacks may register.
   */
  hubApproval?: boolean;
}

/**
 * A callback an app may register when registration is open: https, or plain http on this
 * computer's loopback (what desktop and command-line clients use, RFC 8252). Never credentials or
 * a fragment.
 */
export function isAcceptableCallback(uri: string): boolean {
  if (uri.length > MAX_REDIRECT_URI_LENGTH || uri.includes("#")) return false;
  const url = URL.parse(uri);
  if (!url || url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return (
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]")
  );
}

/** Mounts the line's public OAuth routes on the same listener as its MCP endpoint. */
export function createOAuthConnector(
  token: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  options: OAuthOptions = {},
):
  | { resourceMetadata: string; mount(app: HttpApp): void; requests: OAuthRequests | null }
  | undefined {
  const configuredIssuer = env.OAUTH_ISSUER_URL?.trim();
  if (!configuredIssuer || token === undefined) return undefined;

  const { origin, pathname: line } = new URL(configuredIssuer);
  const issuer = origin + line;
  if (
    !issuer.startsWith("https://") ||
    !/^\/[a-z0-9-]+$/.test(line) ||
    configuredIssuer !== issuer
  ) {
    throw new Error("OAUTH_ISSUER_URL must be https://<domain>/<label>");
  }
  const appKeys = options.appKeys;
  const hubApproval = options.hubApproval === true && appKeys !== undefined;
  const configuredRedirects = env.OAUTH_REDIRECT_URIS?.trim();
  const openRegistration = hubApproval && !configuredRedirects;
  const allowed = new Set(
    (configuredRedirects || DEFAULT_REDIRECT_URIS).split(",").map((uri) => uri.trim()),
  );
  const isAllowedRedirect = (uri: string) =>
    openRegistration ? isAcceptableCallback(uri) : allowed.has(uri);
  for (const uri of allowed) {
    const url = URL.parse(uri);
    if (url?.protocol !== "https:" || url.username || url.password || uri.includes("#")) {
      throw new Error(
        "OAUTH_REDIRECT_URIS must contain HTTPS callback URLs without credentials or fragments",
      );
    }
  }

  const resourcePath = `/.well-known/oauth-protected-resource${line}/mcp`;
  const serverPath = `/.well-known/oauth-authorization-server${line}`;
  const resource = {
    resource: `${issuer}/mcp`,
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
  };
  const server = {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
  };

  // A public client ID signs its registered callbacks and is scoped to this issuer and line key.
  const clientKey = createHmac("sha256", token).update(`oauth-client-id:${issuer}`).digest();
  const sign = (payload: string) =>
    createHmac("sha256", clientKey).update(payload).digest("base64url");
  const tokenHash = sha256(token);
  const codes = new Map<string, Code>();
  const pending = new Map<string, PendingRequest>();

  function validateAuthorization(params: URLSearchParams): Grant | undefined {
    const clientId = params.get("client_id");
    const redirectUri = params.get("redirect_uri");
    const challenge = params.get("code_challenge");
    if (
      params.get("response_type") !== "code" ||
      params.get("code_challenge_method") !== "S256" ||
      !challenge ||
      !/^[A-Za-z0-9_-]{43}$/.test(challenge) ||
      !clientId ||
      !redirectUri ||
      !isAllowedRedirect(redirectUri)
    )
      return undefined;
    const separator = clientId.lastIndexOf(".");
    if (separator < 1) return undefined;
    const payload = clientId.slice(0, separator);
    const signature = clientId.slice(separator + 1);
    if (!timingSafeEqual(sha256(signature), sha256(sign(payload)))) return undefined;

    const [, ...registeredUris] = JSON.parse(
      Buffer.from(payload, "base64url").toString(),
    ) as string[];
    if (!registeredUris.includes(redirectUri)) return undefined;
    return { clientId, redirectUri, challenge };
  }

  async function register(request: Request): Promise<Response> {
    const body = await readBody(request, "application/json");
    let redirectUris: unknown;
    try {
      redirectUris = body && JSON.parse(body)?.redirect_uris;
    } catch {
      return oauthError("invalid_client_metadata");
    }
    if (
      !Array.isArray(redirectUris) ||
      redirectUris.length === 0 ||
      redirectUris.length > MAX_REDIRECT_URIS ||
      !redirectUris.every((uri) => typeof uri === "string" && isAllowedRedirect(uri))
    )
      return oauthError("invalid_redirect_uri");

    const payload = Buffer.from(JSON.stringify([randomValue(), ...redirectUris])).toString(
      "base64url",
    );
    return Response.json(
      {
        client_id: `${payload}.${sign(payload)}`,
        redirect_uris: redirectUris,
        token_endpoint_auth_method: "none",
      },
      { status: 201, headers: { "cache-control": "no-store" } },
    );
  }

  function issueCode(grant: Grant, state: string | null, app?: string): string {
    const now = Date.now();
    for (const [value, code] of codes) {
      if (hasExpired(code, now)) codes.delete(value);
    }
    const code = randomValue();
    codes.set(code, { ...grant, expiresAt: now + CODE_LIFETIME_MS, ...(app ? { app } : {}) });
    const redirect = new URL(grant.redirectUri);
    redirect.searchParams.set("code", code);
    if (state !== null) redirect.searchParams.set("state", state);
    return redirect.href;
  }

  /** The waiting request `id`, or `null`; expired ones are dropped on the way. */
  function waiting(id: string): PendingRequest | null {
    const now = Date.now();
    for (const [value, request] of pending) {
      if (request.expiresAt <= now) pending.delete(value);
    }
    return pending.get(id) ?? null;
  }

  /** Parks the sign-in and sends the person's browser to the hub page that asks them. */
  function sendToHub(grant: Grant, state: string | null): Response {
    const id = randomValue();
    if (pending.size >= MAX_PENDING_REQUESTS) {
      const oldest = pending.keys().next().value;
      if (oldest !== undefined) pending.delete(oldest);
    }
    pending.set(id, {
      grant,
      state,
      app: new URL(grant.redirectUri).host,
      expiresAt: Date.now() + REQUEST_LIFETIME_MS,
    });
    const approval = new URL(`${origin}/_hub/connect${line}`);
    approval.searchParams.set("request", id);
    return new Response(null, {
      status: 302,
      headers: {
        location: approval.href,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    });
  }

  const requests: OAuthRequests | null = hubApproval
    ? {
        describe(id) {
          const request = waiting(id);
          return request ? { app: request.app } : null;
        },
        approve(id) {
          const request = waiting(id);
          if (!request) return { error: "unknown" };
          if (appKeys.list().length >= MAX_APP_KEYS) return { error: "full" };
          pending.delete(id);
          return { location: issueCode(request.grant, request.state, request.app) };
        },
        deny(id) {
          const request = waiting(id);
          if (!request) return null;
          pending.delete(id);
          const redirect = new URL(request.grant.redirectUri);
          redirect.searchParams.set("error", "access_denied");
          if (request.state !== null) redirect.searchParams.set("state", request.state);
          return { location: redirect.href };
        },
      }
    : null;

  async function authorize(request: Request): Promise<Response> {
    const params = new URL(request.url).searchParams;
    const grant = validateAuthorization(params);
    if (!grant) return signInPage(line.slice(1), "invalid");
    if (hubApproval) {
      return request.method === "GET"
        ? sendToHub(grant, params.get("state"))
        : signInPage(line.slice(1), "invalid");
    }
    if (request.method === "GET") return signInPage(line.slice(1), "sign-in");

    const form = await readForm(request);
    const key = form.get("access_key") ?? "";
    if (!timingSafeEqual(sha256(key), tokenHash)) return signInPage(line.slice(1), "incorrect-key");

    return new Response(null, {
      status: 302,
      headers: {
        location: issueCode(grant, params.get("state")),
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    });
  }

  async function exchange(request: Request): Promise<Response> {
    const form = await readForm(request);
    const value = form.get("code") ?? "";
    const code = codes.get(value);
    const verifier = form.get("code_verifier") ?? "";
    if (
      form.get("grant_type") !== "authorization_code" ||
      !code ||
      hasExpired(code, Date.now()) ||
      code.clientId !== form.get("client_id") ||
      code.redirectUri !== form.get("redirect_uri") ||
      !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
      code.challenge !== sha256(verifier).toString("base64url")
    )
      return oauthError("invalid_grant");

    // There is no await between checking and consuming the code.
    codes.delete(value);
    let accessToken = token;
    if (code.app !== undefined) {
      // Approved on the hub: this app gets a key of its own, never the line's token.
      const made = appKeys?.create(code.app);
      if (!made) return oauthError("invalid_grant");
      accessToken = made.key;
    }
    return Response.json(
      { access_token: accessToken, token_type: "Bearer" },
      { headers: { "cache-control": "no-store", pragma: "no-cache" } },
    );
  }

  return {
    resourceMetadata: origin + resourcePath,
    requests,
    mount(app) {
      app.get(resourcePath, (c) => c.json(resource));
      app.get(`${line}/.well-known/oauth-protected-resource`, (c) => c.json(resource));
      app.get(serverPath, (c) => c.json(server));
      app.get(`${line}/.well-known/oauth-authorization-server`, (c) => c.json(server));
      app.post(`${line}/oauth/register`, (c) => register(c.req.raw));
      app.on(["GET", "POST"], `${line}/oauth/authorize`, (c) => authorize(c.req.raw));
      app.post(`${line}/oauth/token`, (c) => exchange(c.req.raw));
    },
  };
}

function hasExpired(code: Code, now: number): boolean {
  return code.expiresAt <= now;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function randomValue(): string {
  return randomBytes(32).toString("base64url");
}

function oauthError(error: string): Response {
  return Response.json({ error }, { status: 400, headers: { "cache-control": "no-store" } });
}

async function readBody(request: Request, contentType: string): Promise<string | undefined> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== contentType)
    return;
  const reader = request.body?.getReader();
  if (!reader) return;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks).toString("utf8");
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) return;
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

async function readForm(request: Request): Promise<URLSearchParams> {
  return new URLSearchParams(await readBody(request, "application/x-www-form-urlencoded"));
}

const PAGES = {
  "sign-in": { status: 200, message: "" },
  "incorrect-key": { status: 401, message: "Chave incorreta. / Incorrect access key." },
  invalid: { status: 400, message: "Solicitação inválida. / Invalid authorization request." },
};

function signInPage(label: string, page: keyof typeof PAGES): Response {
  const { status, message } = PAGES[page];
  const form =
    page === "invalid"
      ? ""
      : `
    <form method="post">
      <label for="access-key">Chave de acesso desta linha / This line's access key</label>
      <input id="access-key" name="access_key" type="password" autocomplete="current-password" required>
      <button type="submit">Conectar / Connect</button>
    </form>`;
  return new Response(
    `<!doctype html>
<html lang="pt-BR">
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>WhatsApp · ${label}</title>
  <main>
    <h1>WhatsApp · ${label}</h1>
    ${message ? `<p>${message}</p>` : ""}
    ${form}
  </main>
</html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
        "referrer-policy": "no-referrer",
      },
    },
  );
}
