/** The hub's side of `/internal/media`: what it asks an instance, and what it lets through. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMediaClient } from "../hub/media-client.ts";
import { type FakeInstance, startFakeInstance } from "./helpers/fake-instance.ts";
import { CHAT_ID, mediaAnswer } from "./helpers/media-answer.ts";
import { recordingLogger } from "./helpers/recording-logger.ts";

const SECRET = "hub-secret-0123456789abcdef-0123456789";
let fake: FakeInstance;

beforeEach(async () => {
  fake = await startFakeInstance();
});
afterEach(async () => {
  await fake.close();
});

function client(options: { timeoutMs?: number } = {}) {
  const log = recordingLogger();
  const media = createMediaClient({
    secret: SECRET,
    instances: [{ label: "personal", baseUrl: fake.url }],
    logger: log.logger,
    ...options,
  });
  return { media, log };
}

const chat = (over: Record<string, unknown>) => ({ ...mediaAnswer().chats[0], ...over });

describe("reading a number's media", () => {
  it("asks with the shared secret and rebuilds the answer field by field", async () => {
    fake.setMediaAnswer(200, {
      ...mediaAnswer({ extra: "x" }),
      chats: [chat({ jid: "5500000001234@s.whatsapp.net" })],
    });
    const { media } = client();

    const read = await media.read("personal");

    expect(fake.mediaRequests[0]).toMatchObject({
      method: "GET",
      authorization: `Bearer ${SECRET}`,
    });
    expect(read).toEqual({ kind: "ok", media: { ...mediaAnswer(), chats: [chat({})] } });
  });

  it("reads no file as waiting for space from a number that does not send the count", async () => {
    const counts = { files: 3, gone: 1, failed: 0, too_big: 2 };
    fake.setMediaAnswer(200, mediaAnswer({ not_saved: counts }));

    expect(await client().media.read("personal")).toMatchObject({
      kind: "ok",
      media: { not_saved: { ...counts, no_space: 0 } },
    });
  });

  it("says the number does not have it on a 404", async () => {
    fake.setMediaAnswer(404, {});
    expect(await client().media.read("personal")).toEqual({ kind: "absent" });
  });

  it.each([401, 403, 429, 500, 302])("says it did not answer on a %i", async (status) => {
    fake.setMediaAnswer(status, {});
    expect(await client().media.read("personal")).toEqual({ kind: "failed" });
  });

  it("says it did not answer within the time limit", async () => {
    fake.setMediaAnswer(200, mediaAnswer());
    fake.setHang(true);
    expect(await client({ timeoutMs: 50 }).media.read("personal")).toEqual({ kind: "failed" });
  });

  it("knows no number it was not configured with", async () => {
    expect(await client().media.read("nobody")).toEqual({ kind: "failed" });
    expect(fake.mediaRequests).toHaveLength(0);
  });

  it.each([
    ["not JSON", "<html>"],
    ["no chats", mediaAnswer({ chats: undefined })],
    ["a negative size", mediaAnswer({ saved: { files: 1, bytes: -1 } })],
    ["a wrong count", mediaAnswer({ not_saved: { files: "3" } })],
    ["a wrong switch", mediaAnswer({ autosave: "yes" })],
    ["a wrong transcription", mediaAnswer({ transcription: null })],
    ["a wrong id", mediaAnswer({ chats: [chat({ id: "5500000001234@s.whatsapp.net" })] })],
    ["a wrong kind", mediaAnswer({ chats: [chat({ kind: "channel" })] })],
    ["a wrong date", mediaAnswer({ chats: [chat({ last: "yesterday" })] })],
    ["a wrong save", mediaAnswer({ chats: [chat({ save: 1 })] })],
    ["more than 2 MB", mediaAnswer({ padding: "x".repeat(2_100_000) })],
  ])("treats an answer with %s as no answer", async (_what, body) => {
    fake.setMediaAnswer(200, body);
    expect(await client().media.read("personal")).toEqual({ kind: "failed" });
  });

  it.each([
    ["5500000001234@s.whatsapp.net", null],
    ["+55 (31) 98888-1234", null],
    ["Call 5531988881234 now", null],
    ["\u202Eevil\u0007 name\u2066", "evil name"],
    ["", null],
    [`${"a".repeat(79)}😀tail`, `${"a".repeat(79)}😀`],
  ])("shows the name %j as %j", async (sent, shown) => {
    fake.setMediaAnswer(200, mediaAnswer({ chats: [chat({ name: sent })] }));
    const read = await client().media.read("personal");
    expect(read).toMatchObject({ kind: "ok", media: { chats: [{ name: shown }] } });
  });

  it("keeps the last four digits only of an unnamed chat, and only when they are four", async () => {
    fake.setMediaAnswer(
      200,
      mediaAnswer({
        chats: [chat({ name: null, last4: "5531988881234" }), chat({ name: "Ann", last4: "1234" })],
      }),
    );
    const read = await client().media.read("personal");
    if (read.kind !== "ok") throw new Error(read.kind);
    expect(read.media.chats.map((c) => c.last4)).toEqual([undefined, undefined]);
  });

  it("logs the status and the label once per change, never at every read", async () => {
    const { media, log } = client();
    fake.setMediaAnswer(500, {});
    await media.read("personal");
    await media.read("personal");
    fake.setMediaAnswer(200, mediaAnswer());
    await media.read("personal");
    await media.read("personal");
    fake.setMediaAnswer(500, {});
    await media.read("personal");

    const lines = log.lines.map((line) => JSON.parse(line)).filter((l) => l.label === "personal");
    expect(lines.map((line) => line.status)).toEqual([500, 200, 500]);
  });
});

describe("switching a chat", () => {
  it("posts the id and the position, and reports what the number did", async () => {
    fake.setSwitchAnswer(200, { id: CHAT_ID, save: false });
    const { media } = client();

    expect(await media.setSave("personal", CHAT_ID, false)).toBe("ok");
    expect(fake.mediaRequests[0]).toMatchObject({
      method: "POST",
      authorization: `Bearer ${SECRET}`,
      body: JSON.stringify({ id: CHAT_ID, save: false }),
    });
  });

  it.each([
    [404, {}, "unknown"],
    [500, {}, "failed"],
    [200, { id: CHAT_ID, save: true }, "failed"],
  ] as const)("reports a %i %j as %s", async (status, body, outcome) => {
    fake.setSwitchAnswer(status, body);
    expect(await client().media.setSave("personal", CHAT_ID, false)).toBe(outcome);
  });

  it("reports a time-out as its own outcome: what happened is not known", async () => {
    fake.setHang(true);
    expect(await client({ timeoutMs: 50 }).media.setSave("personal", CHAT_ID, false)).toBe(
      "timeout",
    );
  });
});
