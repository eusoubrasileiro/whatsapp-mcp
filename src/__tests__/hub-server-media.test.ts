/** The hub's media routes and card facts, over a real hub and a stub instance. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeInstance, startFakeInstance } from "./helpers/fake-instance.ts";
import {
  type HubHarness,
  type HubHarnessOptions,
  request,
  startHubHarness,
  TEST_INSTANCE_SECRET,
  TEST_PUBLIC_URL,
} from "./helpers/hub-harness.ts";
import { CHAT_ID, mediaAnswer } from "./helpers/media-answer.ts";

let fake: FakeInstance;
let hub: HubHarness | undefined;

beforeEach(async () => {
  fake = await startFakeInstance({
    status: "connected",
    instance: { label: "personal", description: "Personal line" },
    phone_last4: "5678",
  });
  fake.setMediaAnswer(200, mediaAnswer());
  fake.setSwitchAnswer(200, { id: CHAT_ID, save: false });
});

afterEach(async () => {
  await hub?.close();
  hub = undefined;
  await fake.close();
});

async function start(options: Partial<HubHarnessOptions> = {}) {
  hub = await startHubHarness({
    instances: [{ label: "personal", baseUrl: fake.url }],
    media: true,
    ...options,
  });
  await hub.poller.pollOnce();
  return { h: hub, cookie: await hub.login() };
}

const get = (h: HubHarness, cookie?: string, path = "/_hub/media/personal.json") =>
  request(h.url, path, { cookie });

async function post(
  h: HubHarness,
  cookie: string | undefined,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const token = cookie ? JSON.parse((await get(h, cookie)).body || "{}").csrf : "0".repeat(64);
  const before = fake.mediaRequests.length;
  const res = await request(h.url, "/_hub/media/personal", {
    method: "POST",
    cookie,
    headers: {
      "content-type": "application/json",
      "x-csrf-token": token ?? "",
      origin: TEST_PUBLIC_URL,
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { res, sent: fake.mediaRequests.slice(before).filter((r) => r.method === "POST") };
}

const SWITCH_OFF = { id: CHAT_ID, save: false };

describe("GET /_hub/media/<label>.json", () => {
  it("answers what the number said, plus the form's token", async () => {
    const { h, cookie } = await start();

    const res = await get(h, cookie);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const { csrf, ...media } = JSON.parse(res.body);
    expect(csrf).toMatch(/^[0-9a-f]{64}$/);
    expect(media).toEqual(mediaAnswer());
  });

  it("needs a session and asks the number nothing without one", async () => {
    const { h } = await start();
    const before = fake.mediaRequests.length;

    const res = await get(h);

    expect(res.status).toBe(401);
    expect(fake.mediaRequests).toHaveLength(before);
  });

  it.each([
    [404, 404],
    [500, 502],
    [401, 502],
    [429, 502],
  ])("answers a number's %i with %i", async (theirs, ours) => {
    const { h, cookie } = await start();
    fake.setMediaAnswer(theirs, {});

    expect((await get(h, cookie)).status).toBe(ours);
  });

  it("is a 404 for a number the hub does not show, and without the hub secret", async () => {
    const { h, cookie } = await start();
    expect((await get(h, cookie, "/_hub/media/nobody.json")).status).toBe(404);
    await h.close();

    const off = await start({ media: false });
    expect((await get(off.h, off.cookie)).status).toBe(404);
  });
});

describe("POST /_hub/media/<label>", () => {
  it("switches the chat on the number and answers its position", async () => {
    const { h, cookie } = await start();

    const { res, sent } = await post(h, cookie, SWITCH_OFF);

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual(SWITCH_OFF);
    expect(sent).toEqual([
      {
        method: "POST",
        authorization: `Bearer ${TEST_INSTANCE_SECRET}`,
        body: JSON.stringify(SWITCH_OFF),
      },
    ]);
  });

  it.each([
    ["a missing token", { "x-csrf-token": "" }],
    ["a wrong token", { "x-csrf-token": "f".repeat(64) }],
    ["another origin", { origin: "https://evil.example.com" }],
  ])("refuses %s with 403 and sends nothing", async (_what, headers) => {
    const { h, cookie } = await start();

    const { res, sent } = await post(h, cookie, SWITCH_OFF, headers);

    expect(res.status).toBe(403);
    expect(sent).toEqual([]);
  });

  it("refuses with 401 and sends nothing once the session ended", async () => {
    const { h } = await start();

    const { res, sent } = await post(h, undefined, SWITCH_OFF);

    expect(res.status).toBe(401);
    expect(sent).toEqual([]);
  });

  it.each([
    ["not JSON", "{"],
    ["no position", { id: CHAT_ID }],
    ["an id that is not one", { id: "../x", save: true }],
    ["too long a body", { id: CHAT_ID, save: true, pad: "x".repeat(2000) }],
  ])("refuses a body with %s", async (_what, body) => {
    const { h, cookie } = await start();

    const { res, sent } = await post(h, cookie, body);

    expect([400, 413]).toContain(res.status);
    expect(sent).toEqual([]);
  });

  it.each([
    [404, 404],
    [500, 502],
  ])("answers a number's %i with %i", async (theirs, ours) => {
    const { h, cookie } = await start();
    fake.setSwitchAnswer(theirs, {});

    expect((await post(h, cookie, SWITCH_OFF)).res.status).toBe(ours);
  });

  it("answers 504 when the number did not answer in time", async () => {
    const { h, cookie } = await start({ mediaTimeoutMs: 100 });
    const token = JSON.parse((await get(h, cookie)).body).csrf;
    fake.setHang(true);

    const res = await request(h.url, "/_hub/media/personal", {
      method: "POST",
      cookie,
      headers: { "content-type": "application/json", "x-csrf-token": token },
      body: JSON.stringify(SWITCH_OFF),
    });

    expect(res.status).toBe(504);
  });
});

describe("the facts on a number's card", () => {
  const facts = async (h: HubHarness, cookie: string) =>
    JSON.parse((await get(h, cookie, "/_hub/status.json")).body).instances[0].facts;

  it("are in status.json as people read them", async () => {
    const { h, cookie } = await start();

    expect(await facts(h, cookie)).toEqual({
      saved: "1.5 GB · 340 files",
      not_saved: "3 files: 2 too large, 1 already removed by WhatsApp",
      transcribed: "12 min of 40 h",
      unsaved: 0,
      no_space: 0,
    });
  });

  it("are written in the page's language", async () => {
    const { h, cookie } = await start({ lang: "pt-BR" });

    expect(await facts(h, cookie)).toMatchObject({
      saved: "1,5 GB · 340 arquivos",
      transcribed: "12 min de 40 h",
    });
  });

  it("leaves out what does not apply", async () => {
    fake.setMediaAnswer(
      200,
      mediaAnswer({
        saved: { files: 1, bytes: 900 },
        not_saved: { files: 0, gone: 0, failed: 0, too_big: 0 },
        transcription: { enabled: false, seconds: 0, max_seconds: 0 },
      }),
    );
    const { h, cookie } = await start();

    expect(await facts(h, cookie)).toEqual({
      saved: "900 B · 1 file",
      not_saved: null,
      transcribed: null,
      unsaved: 0,
      no_space: 0,
    });
  });

  it("says files that are still waiting, and failed ones", async () => {
    fake.setMediaAnswer(
      200,
      mediaAnswer({
        not_saved: { files: 4, gone: 0, failed: 1, too_big: 0 },
        transcription: { enabled: true, seconds: 3900, max_seconds: 0 },
      }),
    );
    const { h, cookie } = await start();

    expect(await facts(h, cookie)).toMatchObject({
      not_saved: "4 files: 1 failed to save, 3 waiting to be saved",
      transcribed: "1 h 5 min",
      unsaved: 1,
      no_space: 0,
    });
  });

  it.each([
    ["gone", 0, "2 files: 2 already removed by WhatsApp"],
    ["too_big", 0, "2 files: 2 too large"],
    ["failed", 2, "2 files: 2 failed to save"],
    ["waiting", 0, "2 files: 2 waiting to be saved"],
    ["no_space", 0, "2 files: 2 waiting for disk space"],
  ] as const)(
    "counts for the top line only the files that failed (%s)",
    async (reason, unsaved, sentence) => {
      const counts = { files: 2, gone: 0, failed: 0, too_big: 0 };
      fake.setMediaAnswer(
        200,
        mediaAnswer({
          not_saved: reason === "waiting" ? counts : { ...counts, [reason]: 2 },
        }),
      );
      const { h, cookie } = await start();

      expect(await facts(h, cookie)).toMatchObject({ not_saved: sentence, unsaved });
    },
  );

  it("says files that wait for disk space once, and for the top line", async () => {
    fake.setMediaAnswer(
      200,
      mediaAnswer({ not_saved: { files: 5, gone: 0, failed: 0, too_big: 0, no_space: 3 } }),
    );
    const { h, cookie } = await start();

    expect(await facts(h, cookie)).toMatchObject({
      not_saved: "5 files: 3 waiting for disk space, 2 waiting to be saved",
      unsaved: 0,
      no_space: 3,
    });
  });

  it("are read once a minute, kept for ten without an answer, then left out", async () => {
    const { h, cookie } = await start();
    const reads = () => fake.mediaRequests.length;
    expect(reads()).toBe(1);

    await h.poller.pollOnce();
    h.clock.now += 59_000;
    await h.poller.pollOnce();
    expect(reads()).toBe(1);

    fake.setMediaAnswer(500, {});
    h.clock.now += 1_000;
    await h.poller.pollOnce();
    expect(reads()).toBe(2);
    expect(await facts(h, cookie)).toBeDefined();

    h.clock.now += 9 * 60_000 + 1_000;
    await h.poller.pollOnce();
    expect(await facts(h, cookie)).toBeUndefined();
  });

  it("are not drawn, nor the section, for a number without the route", async () => {
    fake.setMediaAnswer(404, {});
    const { h, cookie } = await start();

    expect(await facts(h, cookie)).toBeUndefined();
    const page = (await get(h, cookie, "/")).body;
    expect(page).not.toContain('data-role="media"');
    expect(page).not.toContain('data-role="facts"');
    expect(page).toContain("Connect a client");
  });

  it("are not drawn, nor the section, without the hub secret", async () => {
    const { h, cookie } = await start({ media: false });

    expect(await facts(h, cookie)).toBeUndefined();
    expect((await get(h, cookie, "/")).body).not.toContain('data-role="media"');
    expect(fake.mediaRequests).toHaveLength(0);
  });

  it("do not delay the state when the number is slow to answer them", async () => {
    fake.setMediaHang(true);
    hub = await startHubHarness({
      instances: [{ label: "personal", baseUrl: fake.url }],
      media: true,
      mediaTimeoutMs: 20_000,
    });

    hub.poller.start();

    // Well before the media question gives up: the state must not wait for it.
    await expect.poll(() => hub?.poller.views()[0].state, { timeout: 1_500 }).toBe("connected");
    expect(fake.mediaRequests).toHaveLength(1);
    expect(hub.poller.views()[0].facts).toBeUndefined();
  });
});
