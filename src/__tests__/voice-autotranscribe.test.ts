import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAudioAutotranscribe, readAudioAutotranscribeEnv } from "../audio-autotranscribe.ts";
import {
  getMessageById,
  initializeDatabase,
  resetDatabase,
  storeMessage,
  updateMessageMediaObjectKey,
} from "../database.ts";
import { emitInbound, resetInboundBus } from "../inbound-bus.ts";
import { createMediaAutosave } from "../media-autosave.ts";
import { transcribeOnce } from "../media-text.ts";
import { resetStorageClient, setStorageClient } from "../storage.ts";
import { tempData, writes } from "./helpers/media.ts";

const CHAT = "111@lid";
const START = new Date("2026-12-28T12:00:00Z");
const MINUTE = 60_000;
const logger = pino({ level: "silent" });
/** For waits on real work (ffmpeg), which is slow to start on a busy machine. */
const SLOW = { timeout: 10_000 };
/** Every queue and saver a test made, so none outlives its test. */
const workers: { stop(): void; drain(): Promise<void> }[] = [];
function tracked<T extends (typeof workers)[number]>(worker: T): T {
  workers.push(worker);
  return worker;
}

/** A real WAV of one silent second, so ffmpeg has something to read. */
function wav(seconds = 1): Buffer {
  const data = Buffer.alloc(16_000 * 2 * seconds);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

let clock: Date;
let stored: Map<string, Buffer>;
/** What the media store answers instead of the file. */
let storeError: Error | null;
let request: ReturnType<typeof vi.fn>;
const later = (ms: number) => {
  clock = new Date(clock.getTime() + ms);
};

const answer = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const transcript = (text = "O orçamento ficou pronto", duration: number | undefined = 30) =>
  answer({ text, duration });

function receive(id: string, over: Record<string, unknown> = {}, bytes = wav()) {
  const chat = (over.chat_jid as string) ?? CHAT;
  storeMessage({
    id,
    chat_jid: chat,
    sender: chat,
    content: "[Audio]",
    timestamp: new Date(clock.getTime() - MINUTE),
    is_from_me: false,
    media_type: "ptt",
    mimetype: "audio/ogg; codecs=opus",
    media_key: "a2V5",
    direct_path: `/v/${id}`,
    file_length: bytes.length,
    file_sha256: createHash("sha256").update(bytes).digest("base64"),
    ...over,
  } as never);
  stored.set(`k/${id}`, bytes);
  if (over.saved !== false) updateMessageMediaObjectKey(id, chat, `k/${id}`);
}
const text = (id: string, chat = CHAT) => getMessageById(id, chat)?.media_text?.text ?? null;

function queue(over: Partial<Parameters<typeof createAudioAutotranscribe>[0]> = {}) {
  return tracked(createAudioAutotranscribe({ logger, maxHours: 40, now: () => clock, ...over }));
}

let data: ReturnType<typeof tempData>;

beforeEach(() => {
  data = tempData();
  initializeDatabase(":memory:");
  clock = START;
  stored = new Map();
  storeError = null;
  process.env.OPENROUTER_API_KEY = "test-key";
  setStorageClient({
    putObject: async (_bucket: string, key: string, data: Readable) =>
      stored.set(key, await buffer(data)),
    statObject: async (_bucket: string, key: string) => {
      if (storeError) throw storeError;
      const file = stored.get(key);
      if (!file) throw Object.assign(new Error("Not Found"), { code: "NotFound" });
      return { size: file.length };
    },
    getObject: async (_bucket: string, key: string) => {
      if (storeError) throw storeError;
      const file = stored.get(key);
      if (!file) throw Object.assign(new Error("Not Found"), { code: "NoSuchKey" });
      return [file];
    },
  } as never);
  request = vi.fn(async () => transcript());
  vi.stubGlobal("fetch", request);
});
afterEach(async () => {
  // Stopped first; then drain() only waits for what is under way, which still needs the stubs.
  const made = workers.splice(0);
  for (const worker of made) worker.stop();
  await Promise.all(made.map((worker) => worker.drain()));
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete process.env.OPENROUTER_API_KEY;
  resetDatabase();
  resetStorageClient();
  resetInboundBus();
  data.remove();
}, 30_000);

describe("audios from people get their text by themselves", () => {
  it("gives a person's audio its text without a tool call", { timeout: 30_000 }, async () => {
    const bytes = wav();
    receive("a", { saved: false }, bytes);
    stored.clear();
    const saver = tracked(
      createMediaAutosave({
        download: writes(bytes),
        logger,
        maxBytes: 1_000_000,
        isConnected: () => true,
        freeBytes: async () => Number.POSITIVE_INFINITY,
        now: () => clock,
      }),
    );
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const q = queue();
    saver.start();
    q.start();
    emitInbound({ id: "a", chat_jid: CHAT, is_from_me: false });
    await vi.waitFor(() => expect(getMessageById("a", CHAT)?.media_object_key).toBeTruthy(), SLOW);

    vi.advanceTimersByTime(30_000);

    await vi.waitFor(() => expect(text("a")).toBe("O orçamento ficou pronto"), SLOW);
  });

  it("takes sent and received, newest first, from every kind of person address", async () => {
    const said: string[] = [];
    request.mockImplementation(async (_url, init) => {
      said.push(((init.body as FormData).get("file") as File).name);
      return transcript();
    });
    receive("old", {
      chat_jid: "1@s.whatsapp.net",
      timestamp: new Date(START.getTime() - 3_600_000),
    });
    receive("mine", { is_from_me: true, media_type: "audio", chat_jid: "2@hosted" });
    receive("new", { chat_jid: "3@hosted.lid", timestamp: START });

    await queue().drain();

    expect(said).toEqual(["new.flac", "mine.flac", "old.flac"]);
  });

  it("leaves groups, news channels and broadcast lists alone", async () => {
    receive("group", { chat_jid: "1@g.us" });
    receive("channel", { chat_jid: "1@newsletter" });
    receive("status", { chat_jid: "status@broadcast" });
    receive("list", { chat_jid: "123@broadcast" });
    receive("photo", { media_type: "image" });
    receive("unsaved", { saved: false });
    receive("yesterday", { timestamp: new Date(START.getTime() - 25 * 3_600_000) });

    await queue().drain();

    expect(request).not.toHaveBeenCalled();
  });

  it("does not pay again after a restart, for a known text or for silence", async () => {
    request.mockImplementationOnce(async () => transcript("", 4));
    receive("silent");
    receive("said", { timestamp: new Date(START.getTime() - 2 * MINUTE) });
    await queue().drain();
    await queue().drain();

    expect(request).toHaveBeenCalledTimes(2);
    expect(text("silent")).toBe("");
    expect(text("said")).toBe("O orçamento ficou pronto");
  });

  it("stops at the monthly limit, also after a restart, and starts again next month", async () => {
    clock = new Date("2026-12-31T23:00:00Z");
    const info = vi.fn();
    const limited = () =>
      queue({
        maxHours: 60 / 3600,
        logger: { ...logger, info, warn: info, error: info, debug: () => {} } as never,
      });
    request.mockImplementation(async () => transcript("oi", 40));
    receive("a");
    receive("b");
    receive("c");
    const q = limited();
    await q.drain();
    await q.drain();
    expect(request).toHaveBeenCalledTimes(2);
    expect(info.mock.calls.filter((c) => /limit/i.test(String(c[c.length - 1])))).toHaveLength(1);

    await limited().drain();
    expect(request).toHaveBeenCalledTimes(2);

    later(2 * 3_600_000);
    await limited().drain();
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("counts the length of the audio when the provider gives none", async () => {
    request.mockImplementation(async () => answer({ text: "oi" }));
    receive("a", {}, wav(3));
    receive("b", { timestamp: new Date(START.getTime() - 2 * MINUTE) });

    await queue({ maxHours: 3 / 3600 }).drain();

    expect(request).toHaveBeenCalledTimes(1);
    expect(getMessageById("a", CHAT)?.media_text?.duration_s).toBe(3);
  });

  it("tries a failing audio three times at most, also across a restart", async () => {
    request.mockImplementation(async () => answer({ error: "bad audio" }, 400));
    receive("bad");
    await queue().drain();
    await queue().drain();
    expect(request).toHaveBeenCalledTimes(1);
    later(10 * MINUTE);
    await queue().drain();
    expect(request).toHaveBeenCalledTimes(2);
    later(59 * MINUTE);
    await queue().drain();
    expect(request).toHaveBeenCalledTimes(2);
    later(MINUTE);
    await queue().drain();
    later(10 * 60 * MINUTE);
    await queue().drain();
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("counts a file ffmpeg cannot read, or gone from the store, as a failed try", async () => {
    receive("garbage", {}, Buffer.from("not audio at all"));
    receive("gone", { timestamp: new Date(START.getTime() - 2 * MINUTE) });
    stored.delete("k/gone");
    const q = queue();
    await q.drain();
    stored.set("k/gone", wav());
    stored.set("k/garbage", wav());
    await q.drain();
    expect(request).not.toHaveBeenCalled();
    later(10 * MINUTE);
    await q.drain();
    expect([text("garbage"), text("gone")]).not.toContain(null);
  });

  it("pauses, without using up a try, when ffmpeg is not there", async () => {
    vi.stubEnv("FFMPEG_BIN", "/nowhere/ffmpeg");
    receive("a");
    const q = queue();
    await q.drain();
    vi.unstubAllEnvs();
    later(5 * MINUTE);
    await q.drain();
    expect(text("a")).toBe("O orçamento ficou pronto");
  });

  it("gives up at once on an empty file and on one that is too large", async () => {
    request.mockImplementation(async () => answer({ error: "too large" }, 413));
    receive("empty", {}, Buffer.alloc(0));
    receive("large", { timestamp: new Date(START.getTime() - 2 * MINUTE) });
    await queue().drain();
    later(3 * 60 * MINUTE);
    await queue().drain();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("pauses, without using up tries, when the provider is down", async () => {
    request.mockImplementation(async () => answer({ error: "down" }, 503));
    receive("a");
    receive("b", { timestamp: new Date(START.getTime() - 2 * MINUTE) });
    const q = queue();
    await q.drain();
    await q.drain();
    expect(request).toHaveBeenCalledTimes(1);

    // 5, 10, 20, 40 minutes, then an hour each time.
    for (const [n, wait] of [5, 10, 20, 40, 60, 60].entries()) {
      later(wait * MINUTE - 1000);
      await q.drain();
      expect(request).toHaveBeenCalledTimes(n + 1);
      later(1000);
      await q.drain();
      expect(request).toHaveBeenCalledTimes(n + 2);
    }

    request.mockImplementation(async () => transcript());
    later(60 * MINUTE);
    await q.drain();
    expect([text("a"), text("b")]).not.toContain(null);
  });

  it.each([
    ["no credit", () => answer({}, 402), 60],
    ["a rate limit with Retry-After", () => answer({}, 429, { "retry-after": "1200" }), 20],
    ["a Retry-After of a day", () => answer({}, 429, { "retry-after": "86400" }), 60],
    ["a model that is gone", () => answer({}, 404), 5],
    ["an answer it cannot read", () => answer({ nothing: true }), 5],
  ])("waits after %s", async (_name, response, minutes) => {
    request.mockImplementationOnce(async () => response());
    receive("a");
    const q = queue();
    await q.drain();
    later(minutes * MINUTE - 1000);
    await q.drain();
    expect(request).toHaveBeenCalledTimes(1);
    later(1000);
    await q.drain();
    expect(text("a")).not.toBeNull();
  });

  it("names the setting once, without the key, when the key is refused", async () => {
    const error = vi.fn();
    request.mockImplementation(async () => answer({ error: "test-key is not valid" }, 401));
    receive("a");
    const q = queue({
      logger: { error, warn: () => {}, info: () => {}, debug: () => {} } as never,
    });
    await q.drain();
    later(5 * MINUTE);
    await q.drain();
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls)).toContain("OPENROUTER_API_KEY");
    expect(JSON.stringify(error.mock.calls)).not.toContain("test-key");
  });

  it("pauses when the store is down or does not answer", async () => {
    storeError = new Error("connect ECONNREFUSED");
    receive("a");
    const q = queue();
    await q.drain();
    storeError = null;
    await q.drain();
    expect(request).not.toHaveBeenCalled();
    later(5 * MINUTE);
    await q.drain();
    expect(text("a")).not.toBeNull();
  });

  it("is off when set to off or when there is no key", () => {
    const base = { S3_ENABLED: "true", OPENROUTER_API_KEY: "k" };
    expect(readAudioAutotranscribeEnv(base)).toEqual({ enabled: true, maxHours: 40 });
    expect(readAudioAutotranscribeEnv({ ...base, AUDIO_AUTOTRANSCRIBE: "OFF" }).enabled).toBe(
      false,
    );
    expect(readAudioAutotranscribeEnv({ ...base, AUDIO_AUTOTRANSCRIBE: "nope" }).enabled).toBe(
      true,
    );
    expect(readAudioAutotranscribeEnv({ S3_ENABLED: "true" }).enabled).toBe(false);
    expect(readAudioAutotranscribeEnv({ OPENROUTER_API_KEY: "k" }).enabled).toBe(false);
    expect(readAudioAutotranscribeEnv({ ...base, AUDIO_PROVIDER: "groq" }).enabled).toBe(false);
    expect(
      readAudioAutotranscribeEnv({ S3_ENABLED: "true", AUDIO_PROVIDER: "groq", GROQ_API_KEY: "g" })
        .enabled,
    ).toBe(true);
    expect(readAudioAutotranscribeEnv({ ...base, AUDIO_PROVIDER: "nobody" }).enabled).toBe(false);
    for (const [raw, hours] of [
      ["10", 10],
      ["0", 0],
      ["banana", 40],
      ["-1", 40],
      ["", 40],
      ["Infinity", 40],
    ] as const) {
      expect(readAudioAutotranscribeEnv({ AUDIO_AUTOTRANSCRIBE_MAX_HOURS: raw }).maxHours).toBe(
        hours,
      );
    }
  });

  it("never logs what was said", async () => {
    const lines: unknown[] = [];
    const log = (...args: unknown[]) => lines.push(args);
    receive("a");
    await queue({ logger: { error: log, warn: log, info: log, debug: log } as never }).drain();
    expect(JSON.stringify(lines)).not.toContain("orçamento");
  });

  it("stops the request after two minutes", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    receive("a");
    await queue().drain();
    expect(timeout).toHaveBeenCalledWith(120_000);
    timeout.mockRestore();
  });

  it("makes one paid call for a tool that asks at the same moment", async () => {
    receive("a");
    await Promise.all([
      queue().drain(),
      transcribeOnce({ id: "a", chat_jid: CHAT }, async () => wav(), logger),
    ]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("records nothing once it is stopped", async () => {
    receive("a");
    receive("b");
    const q = queue();
    request.mockImplementation(async () => {
      q.stop();
      return answer({}, 400);
    });
    await q.drain();
    expect(request).toHaveBeenCalledTimes(1);
  });
});
