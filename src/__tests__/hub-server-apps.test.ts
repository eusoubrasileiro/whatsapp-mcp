import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AppKeyView, AppsClient } from "../hub/apps.ts";
import { type FakeInstance, startFakeInstance } from "./helpers/fake-instance.ts";
import {
  type HubHarness,
  request,
  startHubHarness,
  TEST_PIN,
  TEST_PUBLIC_URL,
} from "./helpers/hub-harness.ts";

const REQUEST = "r".repeat(43);
const KEY = `wak_${"k".repeat(43)}`;
const CALLBACK = "https://agent.meta.ai/oauth/callback";

/** An instance's apps side, in memory, recording what the hub asked for. */
function fakeApps() {
  const keys: AppKeyView[] = [
    {
      id: "0123456789ab",
      name: "claude.ai",
      created_at: "2026-12-01T10:00:00.000Z",
      last_used_at: null,
    },
  ];
  const calls: string[] = [];
  let waiting = true;
  const client: AppsClient = {
    async list(label) {
      calls.push(`list ${label}`);
      return keys;
    },
    async create(label, name) {
      calls.push(`create ${label} ${name}`);
      return { name, key: KEY };
    },
    async revoke(label, id) {
      calls.push(`revoke ${label} ${id}`);
      return true;
    },
    async describe(label, request) {
      return waiting && label === "personal" && request === REQUEST
        ? { app: "agent.meta.ai" }
        : null;
    },
    async approve(label) {
      calls.push(`approve ${label}`);
      waiting = false;
      return { location: `${CALLBACK}?code=abc&state=s1` };
    },
    async deny(label) {
      calls.push(`deny ${label}`);
      waiting = false;
      return { location: `${CALLBACK}?error=access_denied&state=s1` };
    },
  };
  return { client, calls };
}

let personal: FakeInstance;
let hub: HubHarness | undefined;
let apps: ReturnType<typeof fakeApps>;

beforeEach(async () => {
  personal = await startFakeInstance({
    status: "connected",
    instance: { label: "personal", description: "Personal line" },
    phone_last4: "5678",
    apps_available: true,
  });
  apps = fakeApps();
});

afterEach(async () => {
  await hub?.close();
  hub = undefined;
  await personal.close();
});

async function startHub(withApps = true) {
  hub = await startHubHarness({
    instances: [{ label: "personal", baseUrl: personal.url }],
    ...(withApps ? { apps: apps.client } : {}),
  });
  await hub.poller.pollOnce();
  return hub;
}

function tokenIn(body: string, name: string): string {
  return new RegExp(`name="${name}" value="([^"]+)"`).exec(body)?.[1] ?? "";
}

/** Opens the consent page as the browser would, then posts it with `fields`. */
async function answerConsent(h: HubHarness, fields: Record<string, string>, origin?: string) {
  const page = await request(h.url, `/_hub/connect/personal?request=${REQUEST}`);
  return request(h.url, "/_hub/connect/personal", {
    method: "POST",
    headers: origin ? { origin } : {},
    body: new URLSearchParams({
      request: REQUEST,
      token: tokenIn(page.body, "token"),
      ...fields,
    }).toString(),
  });
}

/** Signs in, opens the apps page, then posts it with `fields`. */
async function postApps(h: HubHarness, fields: Record<string, string>) {
  const cookie = await h.login();
  const page = await request(h.url, "/_hub/apps/personal", { cookie });
  return request(h.url, "/_hub/apps/personal", {
    method: "POST",
    cookie,
    headers: { origin: TEST_PUBLIC_URL },
    body: new URLSearchParams({ csrf: tokenIn(page.body, "csrf"), ...fields }).toString(),
  });
}

describe("the consent page an app's sign-in lands on", () => {
  it("shows an Apps link only for instances with app management", async () => {
    const legacy = await startFakeInstance({ status: "connected", instance: { label: "legacy" } });
    try {
      hub = await startHubHarness({
        instances: [
          { label: "personal", baseUrl: personal.url },
          { label: "legacy", baseUrl: legacy.url },
        ],
        apps: apps.client,
      });
      await hub.poller.pollOnce();
      const cookie = await hub.login();
      const page = await request(hub.url, "/", { cookie });
      expect(page.body).toContain('href="/_hub/apps/personal"');
      expect(page.body).not.toContain('href="/_hub/apps/legacy"');
      expect((await request(hub.url, "/_hub/apps/legacy", { cookie })).status).toBe(404);
    } finally {
      await legacy.close();
    }
  });

  it("needs no session, names the app and the number, and asks for the PIN", async () => {
    const h = await startHub();
    const res = await request(h.url, `/_hub/connect/personal?request=${REQUEST}`);
    expect(res.status).toBe(200);
    expect(res.body).toContain(
      "The app at agent.meta.ai wants to read and send WhatsApp messages as personal.",
    );
    expect(res.body).toContain('name="pin"');
    expect(res.headers.get("content-security-policy")).toContain("form-action 'self'");
  });

  it("says the request is gone for an unknown or malformed id, and 404s an unknown number", async () => {
    const h = await startHub();
    expect((await request(h.url, `/_hub/connect/personal?request=${"x".repeat(43)}`)).status).toBe(
      404,
    );
    expect((await request(h.url, "/_hub/connect/personal?request=short")).status).toBe(404);
    expect((await request(h.url, `/_hub/connect/nobody?request=${REQUEST}`)).status).toBe(404);
  });

  it("on Allow with the right PIN sends the browser back to the app, signs the browser in, and pushes a notice", async () => {
    const h = await startHub();
    const res = await answerConsent(h, { pin: TEST_PIN, answer: "allow" }, TEST_PUBLIC_URL);
    expect(res.status).toBe(200);
    expect(res.body).toContain(`content="0;url=${CALLBACK}?code=abc&amp;state=s1"`);
    expect(res.headers.get("set-cookie")).toMatch(/^wa_hub=/);
    expect(apps.calls).toEqual(["approve personal"]);
    expect(h.pushes.map((p) => p.title)).toContain("WhatsApp hub: app connected");
  });

  it("on a wrong PIN shows the page again and approves nothing", async () => {
    const h = await startHub();
    const res = await answerConsent(h, { pin: "wrong", answer: "allow" });
    expect(res.status).toBe(401);
    expect(res.body).toContain("That PIN did not work.");
    expect(apps.calls).toEqual([]);
  });

  it("on Don't allow needs no PIN and sends the app its refusal", async () => {
    const h = await startHub();
    const res = await answerConsent(h, { answer: "deny" });
    expect(res.status).toBe(200);
    expect(res.body).toContain("error=access_denied");
    expect(apps.calls).toEqual(["deny personal"]);
  });

  it("refuses a post without the page's token, or from another site", async () => {
    const h = await startHub();
    const page = await request(h.url, `/_hub/connect/personal?request=${REQUEST}`);
    const fields = { request: REQUEST, pin: TEST_PIN, answer: "allow" };
    const forged = await request(h.url, "/_hub/connect/personal", {
      method: "POST",
      body: new URLSearchParams({ ...fields, token: "0".repeat(64) }).toString(),
    });
    const crossSite = await request(h.url, "/_hub/connect/personal", {
      method: "POST",
      headers: { origin: "https://evil.example.com" },
      body: new URLSearchParams({ ...fields, token: tokenIn(page.body, "token") }).toString(),
    });
    expect(forged.status).toBe(404);
    expect(crossSite.status).toBe(404);
    expect(apps.calls).toEqual([]);
  });

  it("does not exist when the hub cannot reach the instances' apps side", async () => {
    const h = await startHub(false);
    expect((await request(h.url, `/_hub/connect/personal?request=${REQUEST}`)).status).toBe(404);
  });
});

describe("the connected-apps page", () => {
  it("is behind the PIN, and a login comes back to it", async () => {
    const h = await startHub();
    const gate = await request(h.url, "/_hub/apps/personal");
    expect(gate.status).toBe(401);
    expect(gate.body).toContain('value="/_hub/apps/personal"');
  });

  it("lists the keys, and the card links to it", async () => {
    const h = await startHub();
    const cookie = await h.login();
    const page = await request(h.url, "/_hub/apps/personal", { cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain("claude.ai");
    expect(page.body).toContain("never used");
    expect(page.body).not.toContain("wak_");
    const home = await request(h.url, "/", { cookie });
    expect(home.body).toContain('href="/_hub/apps/personal"');
  });

  it("makes a key and shows it once, filled into the snippets", async () => {
    const h = await startHub();
    const res = await postApps(h, { do: "create", name: "Codex on my laptop" });
    expect(res.status).toBe(200);
    expect(res.body).toContain(KEY);
    expect(res.body).toContain(`Bearer ${KEY}`);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(apps.calls).toContain("create personal Codex on my laptop");
  });

  it("shows an error when a key could not be revoked", async () => {
    apps.client.revoke = async () => false;
    const h = await startHub();
    const res = await postApps(h, { do: "revoke", id: "0123456789ab" });
    expect(res.status).toBe(502);
    expect(res.headers.get("location")).toBeNull();
  });

  it("revokes a key and goes back to the list", async () => {
    const h = await startHub();
    const res = await postApps(h, { do: "revoke", id: "0123456789ab" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/_hub/apps/personal");
    expect(apps.calls).toContain("revoke personal 0123456789ab");
  });

  it("makes nothing without the page's token", async () => {
    const h = await startHub();
    const cookie = await h.login();
    const res = await request(h.url, "/_hub/apps/personal", {
      method: "POST",
      cookie,
      body: new URLSearchParams({ csrf: "nope", do: "create", name: "x" }).toString(),
    });
    expect(res.status).toBe(403);
    expect(apps.calls.filter((c) => c.startsWith("create"))).toEqual([]);
  });
});
