/** `POST /_hub/media/<label>/delete`, over a real hub and a stub instance. */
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

const ASKED = { id: CHAT_ID, files: 300, bytes: 1_200_000_000 };
const DONE = { id: CHAT_ID, deleted: 100, files: 200, bytes: 800_000_000 };

beforeEach(async () => {
  fake = await startFakeInstance({
    status: "connected",
    instance: { label: "personal", description: "Personal line" },
    phone_last4: "5678",
  });
  fake.setMediaAnswer(200, mediaAnswer());
  fake.setDeleteAnswer(200, DONE);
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
  const cookie = await hub.login();
  const list = await request(hub.url, "/_hub/media/personal.json", { cookie });
  const token: string = list.body.startsWith("{") ? (JSON.parse(list.body).csrf ?? "") : "";
  return { h: hub, cookie, token };
}

type Started = Awaited<ReturnType<typeof start>>;

async function remove(
  { h, cookie, token }: Started,
  body: unknown = ASKED,
  headers: Record<string, string> = {},
  label = "personal",
) {
  const before = fake.mediaRequests.length;
  const res = await request(h.url, `/_hub/media/${label}/delete`, {
    method: "POST",
    cookie,
    headers: {
      "content-type": "application/json",
      "x-csrf-token": token,
      origin: TEST_PUBLIC_URL,
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const answer = res.body.startsWith("{") ? JSON.parse(res.body) : res.body;
  return { status: res.status, answer, sent: fake.mediaRequests.slice(before) };
}

describe("POST /_hub/media/<label>/delete", () => {
  it("asks the number with the hub's secret and answers what it did", async () => {
    const started = await start();

    const { status, answer, sent } = await remove(started, { ...ASKED, more: "x" });

    expect([status, answer]).toEqual([200, DONE]);
    expect(sent).toEqual([
      {
        method: "POST",
        authorization: `Bearer ${TEST_INSTANCE_SECRET}`,
        body: JSON.stringify(ASKED),
      },
    ]);
  });

  it.each([
    ["no session", { cookie: "" }, {}, 401],
    ["no token", {}, { "x-csrf-token": "" }, 403],
    ["a wrong token", {}, { "x-csrf-token": "f".repeat(64) }, 403],
    ["a foreign origin", {}, { origin: "https://evil.example.com" }, 403],
  ])("refuses %s and reaches no number", async (_what, over, headers, refused) => {
    const started = await start();

    const { status, sent } = await remove({ ...started, ...over }, ASKED, headers);

    expect(status).toBe(refused);
    expect(sent).toEqual([]);
  });

  it.each([
    ["not JSON", "{"],
    ["no numbers", { id: CHAT_ID }],
    ["an id that is not one", { ...ASKED, id: "../x" }],
    ["a count as text", { ...ASKED, files: "300" }],
    ["a negative count", { ...ASKED, files: -1 }],
    ["half a byte", { ...ASKED, bytes: 1.5 }],
    ["a count past 2^53-1", { ...ASKED, bytes: 2 ** 53 }],
  ])("answers 400 to a body with %s", async (_what, body) => {
    const { status, sent } = await remove(await start(), body);

    expect(status).toBe(400);
    expect(sent).toEqual([]);
  });

  it("refuses a body longer than the switch's", async () => {
    const { status, sent } = await remove(await start(), { ...ASKED, pad: "x".repeat(300) });

    expect(status).toBe(413);
    expect(sent).toEqual([]);
  });

  it("passes on a chat said to hold no file", async () => {
    const { sent } = await remove(await start(), { id: CHAT_ID, files: 0, bytes: 0 });

    expect(sent).toHaveLength(1);
  });

  it("is a 404 for a number the hub does not show, and without the hub secret", async () => {
    const on = await start();
    expect((await remove(on, ASKED, {}, "nobody")).status).toBe(404);
    await on.h.close();

    const off = await start({ media: false });
    expect((await remove(off)).status).toBe(404);
  });

  it.each([
    [200, DONE, DONE],
    [409, { id: CHAT_ID, files: 2, bytes: 9 }, { id: CHAT_ID, deleted: 0, files: 2, bytes: 9 }],
    [502, DONE, DONE],
  ])("passes a %i on, rebuilt", async (theirs, body, ours) => {
    const started = await start();
    fake.setDeleteAnswer(theirs, { ...body, jid: "x@g.us", token: "t" });

    const { status, answer } = await remove(started);

    expect([status, answer]).toEqual([theirs, ours]);
  });

  it.each([
    [404, {}, 404],
    [400, { error: "body" }, 400],
    [401, {}, 502],
    [500, DONE, 502],
    [403, DONE, 502],
    [200, {}, 502],
    [200, "<html>", 502],
    [200, { ...DONE, id: "b".repeat(22) }, 502],
    [200, { ...DONE, deleted: undefined }, 502],
    [502, { ...DONE, files: -1 }, 502],
    [409, { id: CHAT_ID, files: 1.5, bytes: 1 }, 502],
  ])("answers a number's %i %j with %i and nothing else", async (theirs, body, ours) => {
    const started = await start();
    fake.setDeleteAnswer(theirs, body);

    const { status, answer } = await remove(started);

    expect([status, answer]).toEqual([ours, {}]);
  });

  it("waits longer for a deletion than for the other media answers", async () => {
    const started = await start({ mediaTimeoutMs: 100, deleteTimeoutMs: 5000 });
    fake.setDeleteAnswer(200, DONE, 300);

    expect((await remove(started)).status).toBe(200);
  });

  it("answers 504 when the number did not answer in time", async () => {
    const started = await start({ deleteTimeoutMs: 100 });
    fake.setDeleteAnswer(200, DONE, 600);

    const { status, answer } = await remove(started);

    expect([status, answer]).toEqual([504, {}]);
  });

  it("answers 502 when the number cannot be reached", async () => {
    const started = await start();
    await fake.close();

    const { status, answer } = await remove(started);

    expect([status, answer]).toEqual([502, {}]);
  });
});
