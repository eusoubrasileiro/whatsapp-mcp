import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AppKeys, createAppKeys, MAX_APP_KEYS } from "../app-keys.ts";
import { createAppsClient } from "../hub/apps.ts";
import type { OAuthRequests } from "../oauth.ts";
import { createQrServer } from "../qr-server.ts";
import { stateOf } from "./helpers/connection-state.ts";
import { recordingLogger } from "./helpers/recording-logger.ts";

const SECRET = "hub-secret-0123456789abcdef-0123456789";
const REQUEST = "q".repeat(43);
const open: Array<() => Promise<void>> = [];
let dir: string;
let keys: AppKeys;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "qr-apps-"));
  keys = createAppKeys({ file: path.join(dir, "app-keys.json") });
});
afterEach(async () => {
  await Promise.all(open.splice(0).map((close) => close()));
  fs.rmSync(dir, { recursive: true, force: true });
});

/** One sign-in waiting for an answer, as the OAuth connector would hold it. */
function oneRequest(): OAuthRequests {
  let waiting = true;
  return {
    describe: (id) => (waiting && id === REQUEST ? { app: "agent.meta.ai" } : null),
    approve(id) {
      if (!waiting || id !== REQUEST) return { error: "unknown" };
      waiting = false;
      return { location: "https://agent.meta.ai/cb?code=c&state=s" };
    },
    deny(id) {
      if (!waiting || id !== REQUEST) return null;
      waiting = false;
      return { location: "https://agent.meta.ai/cb?error=access_denied" };
    },
  };
}

async function startQr(requests: OAuthRequests | null = oneRequest()) {
  const { logger } = recordingLogger();
  const server = createQrServer(logger, () => stateOf({ status: "connected" }), {
    apps: { secret: SECRET, keys, requests },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  open.push(() => new Promise((resolve) => server.close(() => resolve())));
  const client = createAppsClient({
    secret: SECRET,
    instances: [{ label: "pessoal", baseUrl: url }],
  });
  return { url, client };
}

describe("the instance's app routes, through the hub's client", () => {
  it("makes, lists and revokes keys, and a made key works", async () => {
    const { client } = await startQr();
    const made = await client.create("pessoal", "  Codex\non my laptop ");
    if (made === null || made === "full") throw new Error("no key");
    expect(made.name).toBe("Codex on my laptop");
    expect(keys.verify(made.key)).toBe(true);

    const listed = await client.list("pessoal");
    expect(listed?.map((k) => k.name)).toEqual(["Codex on my laptop"]);
    expect(JSON.stringify(listed)).not.toContain("wak_");

    expect(await client.revoke("pessoal", listed?.[0].id ?? "")).toBe(true);
    expect(keys.verify(made.key)).toBe(false);
    expect(await client.list("pessoal")).toEqual([]);
  });

  it("says full when the line holds the most keys", async () => {
    const { client } = await startQr();
    for (let i = 0; i < MAX_APP_KEYS; i++) keys.create(`app ${i}`);
    expect(await client.create("pessoal", "one more")).toBe("full");
  });

  it("describes, approves and denies a waiting sign-in once", async () => {
    const { client } = await startQr();
    expect(await client.describe("pessoal", REQUEST)).toEqual({ app: "agent.meta.ai" });
    expect(await client.approve("pessoal", REQUEST)).toEqual({
      location: "https://agent.meta.ai/cb?code=c&state=s",
    });
    expect(await client.approve("pessoal", REQUEST)).toBeNull();
    expect(await client.deny("pessoal", REQUEST)).toBeNull();
    expect(await client.describe("pessoal", REQUEST)).toBeNull();
  });

  it("answers an empty 401 to anyone without the shared secret", async () => {
    const { url } = await startQr();
    keys.create("secret app");
    for (const [method, route] of [
      ["GET", "/internal/app-keys"],
      ["POST", "/internal/app-keys"],
      ["POST", "/internal/app-keys/revoke"],
      ["GET", `/internal/oauth-request?id=${REQUEST}`],
      ["POST", "/internal/oauth-request/approve"],
      ["POST", "/internal/oauth-request/deny"],
    ]) {
      const res = await fetch(`${url}${route}`, {
        method,
        headers: { authorization: "Bearer not-the-secret", "content-type": "application/json" },
        body: method === "POST" ? JSON.stringify({ name: "x", id: REQUEST }) : undefined,
      });
      expect(res.status, route).toBe(401);
      expect(await res.text()).toBe("");
    }
    expect(keys.list().map((k) => k.name)).toEqual(["secret app"]);
  });

  it("has no sign-in routes when the line does not use hub approval", async () => {
    const { client } = await startQr(null);
    expect(await client.describe("pessoal", REQUEST)).toBeNull();
    expect(await client.list("pessoal")).toEqual([]);
  });

  it("the client gives up on a number it does not know", async () => {
    const { client } = await startQr();
    expect(await client.list("nobody")).toBeNull();
    expect(await client.create("nobody", "x")).toBeNull();
  });
});
