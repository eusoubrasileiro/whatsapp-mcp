import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastMCP } from "fastmcp";

const DEFAULT_REDIRECT_URIS =
  "https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback";
const CODE_LIFETIME_MS = 10 * 60 * 1000;
const MAX_BODY_BYTES = 16 * 1024;

type HttpApp = ReturnType<FastMCP["getApp"]>;

interface Grant {
  clientId: string;
  redirectUri: string;
  challenge: string;
}

interface Code extends Grant {
  expiresAt: number;
}

/** Mounts the line's public OAuth routes on the same listener as its MCP endpoint. */
export function createOAuthConnector(
  token: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { resourceMetadata: string; mount(app: HttpApp): void } | undefined {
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
  const allowed = new Set(
    (env.OAUTH_REDIRECT_URIS?.trim() || DEFAULT_REDIRECT_URIS).split(",").map((uri) => uri.trim()),
  );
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
      !allowed.has(redirectUri)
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
      !redirectUris.every((uri) => typeof uri === "string" && allowed.has(uri))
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

  async function authorize(request: Request): Promise<Response> {
    const params = new URL(request.url).searchParams;
    const grant = validateAuthorization(params);
    if (!grant) return signInPage(line.slice(1), "invalid");
    if (request.method === "GET") return signInPage(line.slice(1), "sign-in");

    const form = await readForm(request);
    const key = form.get("access_key") ?? "";
    if (!timingSafeEqual(sha256(key), tokenHash)) return signInPage(line.slice(1), "incorrect-key");

    const now = Date.now();
    for (const [value, code] of codes) {
      if (hasExpired(code, now)) codes.delete(value);
    }
    const code = randomValue();
    codes.set(code, { ...grant, expiresAt: now + CODE_LIFETIME_MS });
    const redirect = new URL(grant.redirectUri);
    redirect.searchParams.set("code", code);
    const state = params.get("state");
    if (state !== null) redirect.searchParams.set("state", state);
    return new Response(null, {
      status: 302,
      headers: {
        location: redirect.href,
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
    return Response.json(
      { access_token: token, token_type: "Bearer" },
      { headers: { "cache-control": "no-store", pragma: "no-cache" } },
    );
  }

  return {
    resourceMetadata: origin + resourcePath,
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
