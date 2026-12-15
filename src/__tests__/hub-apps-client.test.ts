import http, { type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createAppsClient } from "../hub/apps.ts";

const SECRET = "shared-instance-secret-0123456789-abcdef";
const REQUEST = "r".repeat(43);
const KEY = `wak_${"k".repeat(43)}`;
const GOOD_KEY_VIEW = {
  id: "0123456789ab",
  name: "claude.ai",
  created_at: "2026-12-01T10:00:00.000Z",
  last_used_at: null,
};

interface Seen {
  method: string;
  url: string;
  authorization: string | undefined;
  body: string;
}

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

/** An instance that answers every call with `status` and `body`, and records what it was sent. */
async function instance(status: number, body: unknown, headers: Record<string, string> = {}) {
  const seen: Seen[] = [];
  server = http.createServer((req: IncomingMessage, res) => {
    let text = "";
    req.on("data", (chunk) => {
      text += chunk;
    });
    req.on("end", () => {
      seen.push({
        method: req.method ?? "",
        url: req.url ?? "",
        authorization: req.headers.authorization,
        body: text,
      });
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = createAppsClient({
    secret: SECRET,
    instances: [{ label: "pessoal", baseUrl: url }],
    timeoutMs: 2000,
  });
  return { client, seen, url };
}

describe("the hub's apps client", () => {
  it("sends the shared secret, and JSON on posts", async () => {
    const { client, seen } = await instance(201, { name: "x", key: KEY });
    await client.create("pessoal", "x");
    expect(seen).toEqual([
      {
        method: "POST",
        url: "/internal/app-keys",
        authorization: `Bearer ${SECRET}`,
        body: JSON.stringify({ name: "x" }),
      },
    ]);
  });

  it("lists keys only when every entry is well formed", async () => {
    expect(await (await instance(200, { keys: [GOOD_KEY_VIEW] })).client.list("pessoal")).toEqual([
      GOOD_KEY_VIEW,
    ]);
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    for (const bad of [
      { ...GOOD_KEY_VIEW, id: "XYZ" },
      { ...GOOD_KEY_VIEW, id: "" },
      { ...GOOD_KEY_VIEW, name: "n".repeat(61) },
      { ...GOOD_KEY_VIEW, name: 7 },
      { ...GOOD_KEY_VIEW, created_at: "" },
      { ...GOOD_KEY_VIEW, last_used_at: 5 },
      null,
      "text",
    ]) {
      const { client } = await instance(200, { keys: [GOOD_KEY_VIEW, bad] });
      expect(await client.list("pessoal"), JSON.stringify(bad)).toBeNull();
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = undefined;
    }
  });

  it("gives no list for a refusal, a non-list or a body that is not JSON", async () => {
    for (const [status, body] of [
      [401, ""],
      [200, { keys: "nope" }],
      [200, "not json"],
      [500, { keys: [] }],
    ] as const) {
      const { client } = await instance(status, body);
      expect(await client.list("pessoal")).toBeNull();
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = undefined;
    }
  });

  it("takes a made key only in the instance's own key format", async () => {
    for (const [status, body, expected] of [
      [201, { name: "x", key: KEY }, { name: "x", key: KEY }],
      [409, { error: "full" }, "full"],
      [201, { name: "x", key: `wak_${"k".repeat(42)}!` }, null],
      [201, { name: "x", key: "k".repeat(47) }, null],
      [201, { name: "", key: KEY }, null],
      [201, { name: "x" }, null],
      [200, { name: "x", key: KEY }, null],
    ] as const) {
      const { client } = await instance(status, body);
      expect(await client.create("pessoal", "x"), JSON.stringify(body)).toEqual(expected);
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = undefined;
    }
  });

  it("revokes only a well-formed id, and only when the instance says so", async () => {
    const yes = await instance(200, { revoked: true });
    expect(await yes.client.revoke("pessoal", "0123456789ab")).toBe(true);
    expect(await yes.client.revoke("pessoal", "../etc")).toBe(false);
    expect(yes.seen).toHaveLength(1);
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    const no = await instance(200, { revoked: false });
    expect(await no.client.revoke("pessoal", "0123456789ab")).toBe(false);
  });

  it("describes, approves and denies only well-formed requests with usable answers", async () => {
    const described = await instance(200, { app: "agent.meta.ai" });
    expect(await described.client.describe("pessoal", REQUEST)).toEqual({ app: "agent.meta.ai" });
    expect(await described.client.describe("pessoal", "short")).toBeNull();
    expect(await described.client.approve("pessoal", "short")).toBeNull();
    expect(await described.client.deny("pessoal", "short")).toBeNull();
    expect(described.seen.map((s) => s.url)).toEqual([`/internal/oauth-request?id=${REQUEST}`]);
    await new Promise<void>((resolve) => server?.close(() => resolve()));

    const back = await instance(200, { location: "https://agent.meta.ai/cb?code=c" });
    expect(await back.client.approve("pessoal", REQUEST)).toEqual({
      location: "https://agent.meta.ai/cb?code=c",
    });
    expect(await back.client.deny("pessoal", REQUEST)).toEqual({
      location: "https://agent.meta.ai/cb?code=c",
    });
    await new Promise<void>((resolve) => server?.close(() => resolve()));

    const evil = await instance(200, { location: "javascript:alert(1)", app: "" });
    expect(await evil.client.approve("pessoal", REQUEST)).toBeNull();
    expect(await evil.client.deny("pessoal", REQUEST)).toBeNull();
    expect(await evil.client.describe("pessoal", REQUEST)).toBeNull();
    await new Promise<void>((resolve) => server?.close(() => resolve()));

    const full = await instance(409, { error: "full" });
    expect(await full.client.approve("pessoal", REQUEST)).toBe("full");
    expect(await full.client.deny("pessoal", REQUEST)).toBeNull();
  });

  it("never follows a redirect, which would carry the secret elsewhere", async () => {
    const { client } = await instance(302, "", { location: "http://127.0.0.1:1/steal" });
    expect(await client.list("pessoal")).toBeNull();
  });
});
