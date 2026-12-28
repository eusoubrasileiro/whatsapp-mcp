import { createHash } from "node:crypto";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { executeDownloadMedia } from "../actions.ts";
import { getMessageById, initializeDatabase, resetDatabase, storeMessage } from "../database.ts";
import { emitInbound, listenerCount, resetInboundBus } from "../inbound-bus.ts";
import { createMediaAutosave, readMediaAutosaveEnv } from "../media-autosave.ts";
import { fetchMedia } from "../media-fetch.ts";
import { resetStorageClient, setStorageClient } from "../storage.ts";

const { downloadMedia } = vi.hoisted(() => ({ downloadMedia: vi.fn() }));
vi.mock("../whatsapp.ts", () => ({ downloadMedia, socketState: { socket: null } }));

const CHAT = "111@lid";
const BYTES = Buffer.from("voice note");
const NOW = new Date("2026-12-27T12:00:00Z");
const logger = pino({ level: "silent" });
const http = (statusCode: number) =>
  Object.assign(new Error(`HTTP ${statusCode}`), { output: { statusCode } });

let stored: Map<string, Buffer>;
let storeDown: boolean;

function receive(id: string, over: Record<string, unknown> = {}) {
  storeMessage({
    id,
    chat_jid: CHAT,
    sender: CHAT,
    content: "[Audio]",
    timestamp: new Date(NOW.getTime() - 60_000),
    is_from_me: false,
    media_type: "ptt",
    mimetype: "audio/ogg; codecs=opus",
    media_key: "a2V5",
    direct_path: `/v/${id}`,
    file_length: BYTES.length,
    file_sha256: createHash("sha256").update(BYTES).digest("base64"),
    ...over,
  } as never);
}
const savedKey = (id: string, chat = CHAT) => getMessageById(id, chat)?.media_object_key ?? null;
const asked = () => downloadMedia.mock.calls.map(([p]) => p.messageId);

function saver(over: Partial<Parameters<typeof createMediaAutosave>[0]> = {}) {
  return createMediaAutosave({
    download: downloadMedia,
    logger,
    maxBytes: 1000,
    isConnected: () => true,
    freeBytes: async () => Number.POSITIVE_INFINITY,
    now: () => clock,
    backlogPauseMs: 0,
    ...over,
  });
}
let clock: Date;

beforeEach(() => {
  initializeDatabase(":memory:");
  clock = NOW;
  stored = new Map();
  storeDown = false;
  downloadMedia.mockReset();
  downloadMedia.mockImplementation(async () => ({
    buffer: BYTES,
    mimetype: "audio/ogg",
    ext: "ogg",
  }));
  setStorageClient({
    putObject: async (_bucket: string, key: string, data: Buffer) => {
      if (storeDown) throw new Error("store is down");
      stored.set(key, data);
    },
  } as never);
});
afterEach(() => {
  resetDatabase();
  resetStorageClient();
  resetInboundBus();
});

describe("saving media as it arrives", () => {
  it("saves received and sent media, newest first, and never asks the phone", async () => {
    receive("old", { timestamp: new Date(NOW.getTime() - 5 * 86_400_000) });
    receive("mine", { is_from_me: true, timestamp: new Date(NOW.getTime() - 120_000) });
    receive("new");

    await saver().drain();

    expect(asked()).toEqual(["new", "mine", "old"]);
    expect(downloadMedia.mock.calls.every(([p]) => p.askPhone === false)).toBe(true);
    expect(stored.get(savedKey("new")!)).toEqual(BYTES);
    expect(savedKey("mine")).not.toBeNull();
    expect(savedKey("old")).not.toBeNull();
  });

  it("leaves out channels, status posts, stickers, files over the limit and files past a month", async () => {
    receive("channel", { chat_jid: "1@newsletter" });
    receive("status", { chat_jid: "status@broadcast" });
    receive("sticker", { media_type: "sticker" });
    receive("huge", { file_length: 1001 });
    receive("ancient", { timestamp: new Date(NOW.getTime() - 32 * 86_400_000) });
    receive("text", { media_type: null, media_key: null, direct_path: null });

    await saver().drain();

    expect(downloadMedia).not.toHaveBeenCalled();
  });

  it("does not try again once WhatsApp no longer has the file", async () => {
    downloadMedia.mockRejectedValue(http(410));
    receive("gone");
    await saver().drain();
    clock = new Date(NOW.getTime() + 7 * 86_400_000);
    await saver().drain();
    expect(asked()).toEqual(["gone"]);
  });

  it("tries a failed file again later, waiting longer each time, then gives up", async () => {
    downloadMedia.mockRejectedValue(new Error("network"));
    receive("flaky");
    const s = saver();
    await s.drain();
    await s.drain();
    expect(asked()).toHaveLength(1);

    clock = new Date(NOW.getTime() + 61_000);
    await s.drain();
    expect(asked()).toHaveLength(2);
    clock = new Date(clock.getTime() + 61_000);
    await s.drain();
    expect(asked()).toHaveLength(2);

    for (let i = 0; i < 10; i++) {
      clock = new Date(clock.getTime() + 13 * 3_600_000);
      await s.drain();
    }
    expect(asked()).toHaveLength(6);
    expect(savedKey("flaky")).toBeNull();
  });

  it("tries again when WhatsApp answers an error that does not mean the file is gone", async () => {
    downloadMedia.mockRejectedValueOnce(http(500));
    receive("busy");
    const s = saver();
    await s.drain();
    clock = new Date(NOW.getTime() + 61_000);
    await s.drain();
    expect(savedKey("busy")).not.toBeNull();
  });

  it("saves live files one after the other, and pauses after a backlog file", async () => {
    receive("live-1");
    receive("live-2", { timestamp: new Date(NOW.getTime() - 120_000) });
    receive("old-1", { timestamp: new Date(NOW.getTime() - 86_400_000) });
    receive("old-2", { timestamp: new Date(NOW.getTime() - 2 * 86_400_000) });
    const s = saver({ backlogPauseMs: 60_000 });
    const done = s.drain();

    await vi.waitFor(() => expect(savedKey("old-1")).not.toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(asked()).toEqual(["live-1", "live-2", "old-1"]);

    s.stop();
    await done;
  });

  it("finishes without an error when nothing is waiting", async () => {
    const error = vi.fn();
    await saver({ logger: { error } as never }).drain();
    expect(error).not.toHaveBeenCalled();
  });

  it("does not store a file whose bytes are not the ones WhatsApp described", async () => {
    downloadMedia.mockResolvedValueOnce({
      buffer: BYTES.subarray(0, 3),
      mimetype: "x",
      ext: "ogg",
    });
    receive("cut");
    const s = saver();
    await s.drain();
    expect(stored.size).toBe(0);
    clock = new Date(NOW.getTime() + 61_000);
    await s.drain();
    expect(savedKey("cut")).not.toBeNull();
  });

  it("stops when the connection drops, and does not count that as a failed try", async () => {
    let connected = true;
    downloadMedia.mockImplementationOnce(async () => {
      connected = false;
      throw new Error("socket closed");
    });
    receive("a");
    const s = saver({ isConnected: () => connected });
    await s.drain();
    await s.drain();
    expect(asked()).toHaveLength(1);
    connected = true;
    await s.drain();
    expect(savedKey("a")).not.toBeNull();
  });

  it("stops while the disk is nearly full", async () => {
    receive("a");
    await saver({ freeBytes: async () => 1024 }).drain();
    expect(downloadMedia).not.toHaveBeenCalled();
  });

  it("does not download the whole backlog while the store is down", async () => {
    storeDown = true;
    receive("a");
    receive("b");
    const s = saver();
    await s.drain();
    expect(asked()).toHaveLength(1);
    storeDown = false;
    clock = new Date(NOW.getTime() + 61_000);
    await s.drain();
    expect([savedKey("a"), savedKey("b")]).not.toContain(null);
  });

  it("starts on a live message and stops listening when closed", async () => {
    const s = saver();
    s.start();
    receive("live");
    emitInbound({ id: "live", chat_jid: CHAT, is_from_me: false });
    await vi.waitFor(() => expect(savedKey("live")).not.toBeNull());
    s.stop();
    expect(listenerCount()).toBe(0);
  });
});

describe("one download for everybody", () => {
  it("shares a download that is already running", async () => {
    receive("a");
    const msg = getMessageById("a", CHAT)!;
    const [x, y] = await Promise.all([
      fetchMedia(msg, { download: downloadMedia, logger, store: true }),
      fetchMedia(msg, { download: downloadMedia, logger, store: true }),
    ]);
    expect(downloadMedia).toHaveBeenCalledTimes(1);
    expect(x.stored).toEqual(y.stored);
  });

  it("lets download_media ask the phone for a file WhatsApp no longer has", async () => {
    receive("a");
    await executeDownloadMedia(logger, { message_id: "a", chat_jid: CHAT, transcribe: false });
    expect(downloadMedia).toHaveBeenCalledWith(expect.objectContaining({ askPhone: true }));
  });

  it("asks the phone when the shared download could not", async () => {
    receive("a");
    const msg = getMessageById("a", CHAT)!;
    downloadMedia.mockRejectedValueOnce(http(410));
    const quiet = fetchMedia(msg, {
      download: downloadMedia,
      logger,
      store: true,
      askPhone: false,
    });
    const tool = fetchMedia(msg, { download: downloadMedia, logger, store: true });
    await expect(quiet).rejects.toThrow("410");
    expect((await tool).buffer).toEqual(BYTES);
  });

  it("gives the bytes to a transcription even when the store is down, but download_media reports it", async () => {
    storeDown = true;
    receive("a");
    const got = await fetchMedia(getMessageById("a", CHAT)!, {
      download: downloadMedia,
      logger,
      store: true,
    });
    expect(got.buffer).toEqual(BYTES);
    expect(got.stored).toBeNull();
    await expect(
      executeDownloadMedia(logger, { message_id: "a", chat_jid: CHAT, transcribe: false }),
    ).rejects.toThrow("store is down");
  });
});

describe("settings", () => {
  it("is on with a media store, off without one or when turned off, and a typo keeps it on", () => {
    expect(readMediaAutosaveEnv({ S3_ENABLED: "true" })).toEqual({
      enabled: true,
      maxBytes: 16 * 1024 * 1024,
    });
    expect(readMediaAutosaveEnv({}).enabled).toBe(false);
    expect(readMediaAutosaveEnv({ S3_ENABLED: "true", MEDIA_AUTOSAVE: "OFF" }).enabled).toBe(false);
    expect(readMediaAutosaveEnv({ S3_ENABLED: "true", MEDIA_AUTOSAVE: "nope" }).enabled).toBe(true);
    expect(readMediaAutosaveEnv({ MEDIA_AUTOSAVE_MAX_MB: "5" }).maxBytes).toBe(5 * 1024 * 1024);
    expect(readMediaAutosaveEnv({ MEDIA_AUTOSAVE_MAX_MB: "0" }).maxBytes).toBe(16 * 1024 * 1024);
  });
});
