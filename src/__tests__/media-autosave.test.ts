import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, stat, truncate, writeFile } from "node:fs/promises";
import path from "node:path";
import { sql } from "drizzle-orm";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { executeDownloadMedia } from "../actions.ts";
import {
  getDb,
  getMessageById,
  initializeDatabase,
  mergeChatPair,
  resetDatabase,
  storeMessage,
} from "../database.ts";
import { setMediaChatSave } from "../db/media-chats.ts";
import { markMediaDeleted } from "../db/media-delete.ts";
import { recordMediaSaveTry } from "../db/media-queue.ts";
import { saveMediaText } from "../db/media-text-store.ts";
import { emitInbound, listenerCount, resetInboundBus } from "../inbound-bus.ts";
import { createMediaAutosave, readMediaAutosaveEnv } from "../media-autosave.ts";
import { fetchMedia, sweepMediaTmp } from "../media-fetch.ts";
import { resetStorageClient, setStorageClient } from "../storage.ts";
import { memoryStore, tempData, writes } from "./helpers/media.ts";
import { mediaMessage } from "./helpers/media-message.ts";

const { downloadMedia } = vi.hoisted(() => ({ downloadMedia: vi.fn() }));
vi.mock("../whatsapp.ts", () => ({ downloadMedia, socketState: { socket: null } }));

const CHAT = "111@lid";
const BYTES = Buffer.from("voice note");
const NOW = new Date("2026-12-27T12:00:00Z");
const logger = pino({ level: "silent" });
const http = (statusCode: number) =>
  Object.assign(new Error(`HTTP ${statusCode}`), { output: { statusCode } });

let store: ReturnType<typeof memoryStore>;
let data: ReturnType<typeof tempData>;

function receive(id: string, over: Record<string, unknown> = {}) {
  storeMessage(mediaMessage(id, CHAT, BYTES, NOW, over));
}
const savedKey = (id: string, chat = CHAT) => getMessageById(id, chat)?.media_object_key ?? null;
const markOf = (id: string, chat = CHAT) =>
  getDb().get<{ key: string | null; ended: string | null; text: string | null }>(
    sql`SELECT media_object_key AS key, media_save_ended AS ended, media_text AS text
        FROM messages WHERE id = ${id} AND chat_jid = ${chat}`,
  );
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
  data = tempData();
  store = memoryStore();
  downloadMedia.mockReset();
  downloadMedia.mockImplementation(writes(BYTES));
  setStorageClient(store.client);
});
afterEach(() => {
  resetDatabase();
  resetStorageClient();
  resetInboundBus();
  data.remove();
});

describe("saving media as it arrives", () => {
  it("saves received and sent media, newest first, and never asks the phone", async () => {
    receive("old", { timestamp: new Date(NOW.getTime() - 5 * 86_400_000) });
    receive("mine", { is_from_me: true, timestamp: new Date(NOW.getTime() - 120_000) });
    receive("new");

    await saver().drain();

    expect(asked()).toEqual(["new", "mine", "old"]);
    expect(downloadMedia.mock.calls.every(([p]) => p.askPhone === false)).toBe(true);
    expect(store.objects.get(savedKey("new")!)).toEqual(BYTES);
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
    downloadMedia.mockImplementationOnce(writes(BYTES.subarray(0, 3)));
    receive("cut");
    const s = saver();
    await s.drain();
    expect(store.objects.size).toBe(0);
    expect(await data.leftovers()).toEqual([]);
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
    store.faults.down = true;
    receive("a");
    receive("b");
    const s = saver();
    await s.drain();
    expect(asked()).toHaveLength(1);
    store.faults.down = false;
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

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

/** Downloads whose message id is listed wait until they are released. */
function held(...ids: string[]) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  downloadMedia.mockImplementation(async (request) => {
    if (ids.includes(request.messageId)) await gate;
    return writes(BYTES)(request);
  });
  return () => release();
}
/** Waits for what must happen, however loaded the machine is. */
const eventually = (check: () => void) => vi.waitFor(check, { timeout: 20_000 });
/** Time for what must not happen to happen. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const tries = (id: string) =>
  getDb().get(sql`SELECT media_save_attempts AS n FROM messages WHERE id = ${id}`);
/** `id` minutes old, so that the order of arrival is plain. */
const aged = (minutes: number) => ({ timestamp: new Date(NOW.getTime() - minutes * 60_000) });

describe("files of any size", { timeout: 30_000 }, () => {
  const byDefault = () => readMediaAutosaveEnv({ S3_ENABLED: "true" }).maxBytes;

  it("saves a file over 16 MiB by default, and one of unknown size", async () => {
    receive("large", { file_length: 200 * MIB });
    receive("unknown", { file_length: null });
    await saver({ maxBytes: byDefault() }).drain();
    expect(savedKey("large")).not.toBeNull();
    expect(savedKey("unknown")).not.toBeNull();
  });

  it("saves a file that an earlier limit skipped, without being told to", async () => {
    receive("skipped", { file_length: 20 * MIB });
    await saver({ maxBytes: 16 * MIB }).drain();
    expect(downloadMedia).not.toHaveBeenCalled();
    await saver({ maxBytes: byDefault() }).drain();
    expect(savedKey("skipped")).not.toBeNull();
  });

  it("saves a small file that arrives during a large one before the large one ends", async () => {
    const release = held("large");
    receive("large", { file_length: 200 * MIB });
    const s = saver({ maxBytes: byDefault() });
    const first = s.drain();
    await eventually(() => expect(asked()).toEqual(["large"]));

    receive("small");
    const second = s.drain();
    await eventually(() => expect(savedKey("small")).not.toBeNull());
    expect(savedKey("large")).toBeNull();

    release();
    await Promise.all([first, second]);
    expect(savedKey("large")).not.toBeNull();
  });

  it.each(["document", "video"])(
    "never has more than one large and one small download, a %s of unknown size being large",
    async (mediaType) => {
      const release = held("large", "unknown", "small", "other");
      receive("large", { file_length: 17 * MIB, ...aged(1) });
      receive("unknown", { file_length: null, media_type: mediaType, ...aged(2) });
      receive("small", { file_length: 16 * MIB, ...aged(3) });
      receive("other", { file_length: null, ...aged(4) });
      const s = saver({ maxBytes: byDefault() });
      const done = s.drain();
      void s.drain();
      await eventually(() => expect(asked()).toHaveLength(2));
      await settle();
      expect(asked().sort()).toEqual(["large", "small"]);
      release();
      await done;
    },
  );

  it("skips only what does not fit on the disk, without using a try, and says so once", async () => {
    const warn = vi.fn();
    let free = 5 * GIB + 100 * MIB;
    receive("too-big", { file_length: 60 * MIB, ...aged(1) });
    receive("fits", { file_length: 40 * MIB, ...aged(2) });
    const s = saver({
      maxBytes: byDefault(),
      freeBytes: async () => free,
      logger: { warn, error: vi.fn() } as never,
    });
    await s.drain();
    await s.drain();
    expect(asked()).toEqual(["fits"]);
    expect(tries("too-big")).toEqual({ n: null });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatchObject({ msgId: "too-big" });

    free = 6 * GIB;
    await s.drain();
    expect(savedKey("too-big")).not.toBeNull();
  });

  it.each([
    ["document", 5 * GIB + 3 * GIB],
    ["video", 5 * GIB + 3 * GIB],
    ["ptt", 5 * GIB + 20 * MIB],
  ])("counts a stated size that is missing for a %s", async (mediaType, free) => {
    receive("unknown", { file_length: null, media_type: mediaType });
    await saver({ freeBytes: async () => free }).drain();
    expect(downloadMedia).not.toHaveBeenCalled();
  });

  it("reserves the space of a download until it ends", async () => {
    const release = held("large");
    receive("large", { file_length: 100 * MIB });
    const s = saver({ maxBytes: byDefault(), freeBytes: async () => 5 * GIB + 210 * MIB });
    const first = s.drain();
    await eventually(() => expect(asked()).toEqual(["large"]));

    receive("small", { file_length: 10 * MIB });
    void s.drain();
    await settle();
    expect(asked()).toEqual(["large"]);

    release();
    await first;
    await s.drain();
    expect(savedKey("small")).not.toBeNull();
  });

  it("aborts a download that outgrows its stated size when the disk runs low", async () => {
    let free = 100 * GIB;
    const warn = vi.fn();
    downloadMedia.mockImplementationOnce(async ({ path: target, signal }) => {
      await writeFile(target, "");
      free = GIB;
      await truncate(target, 65 * MIB);
      await new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      });
      return { ext: "bin" };
    });
    receive("liar");
    const s = saver({
      freeBytes: async () => free,
      logger: { warn, error: vi.fn() } as never,
    });
    await s.drain();
    expect(asked()).toEqual(["liar"]);
    expect(store.objects.size).toBe(0);
    expect(await data.leftovers()).toEqual([]);
    expect(tries("liar")).toEqual({ n: null });
    expect(warn).toHaveBeenCalledTimes(1);

    free = 100 * GIB;
    await s.drain();
    expect(savedKey("liar")).not.toBeNull();
  });

  it("stops both lanes while the store is down", async () => {
    const release = held("large");
    receive("large", { file_length: 200 * MIB });
    receive("large-2", { file_length: 200 * MIB, ...aged(5) });
    receive("small", aged(2));
    store.faults.down = true;
    const s = saver({ maxBytes: byDefault() });
    const done = s.drain();
    // The small lane has failed on the store once its try is written.
    await eventually(() => expect(tries("small")).toEqual({ n: 1 }));
    release();
    await done;
    expect(asked().sort()).toEqual(["large", "small"]);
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
    const tool = fetchMedia(msg, {
      download: downloadMedia,
      logger,
      store: true,
      bytes: () => true,
    });
    await expect(quiet).rejects.toThrow("410");
    expect((await tool).buffer).toEqual(BYTES);
    expect(await data.leftovers()).toEqual([]);
  });

  it("gives the bytes to a transcription even when the store is down, but download_media reports it", async () => {
    store.faults.down = true;
    receive("a");
    const got = await fetchMedia(getMessageById("a", CHAT)!, {
      download: downloadMedia,
      logger,
      store: true,
      bytes: () => true,
    });
    expect(got.buffer).toEqual(BYTES);
    expect(got.stored).toBeNull();
    await expect(
      executeDownloadMedia(logger, { message_id: "a", chat_jid: CHAT, transcribe: false }),
    ).rejects.toThrow("store is down");
  });
});

describe("through a temporary file", () => {
  const big = randomBytes(20 * 1024 * 1024);
  const bigMessage = {
    file_length: big.length,
    file_sha256: createHash("sha256").update(big).digest("base64"),
  };
  const save = () => saver({ maxBytes: big.length }).drain();

  it("sends a large file in parts and leaves no temporary file", async () => {
    downloadMedia.mockImplementation(writes(big));
    receive("big", bigMessage);
    await save();
    expect(store.objects.get(savedKey("big")!)?.equals(big)).toBe(true);
    expect(await data.leftovers()).toEqual([]);
  });

  it("leaves no object and no unfinished parts when the upload is cut", async () => {
    downloadMedia.mockImplementation(writes(big));
    store.faults.cutAtPart = 2;
    receive("big", bigMessage);
    await save();
    expect([...store.objects, ...store.unfinished]).toEqual([]);
    expect(savedKey("big")).toBeNull();
    expect(await data.leftovers()).toEqual([]);
  });

  it.each([
    ["the download is cut", new Error("cut")],
    ["WhatsApp no longer has the file", http(410)],
  ])("leaves no temporary file when %s", async (_name, error) => {
    downloadMedia.mockImplementation(async (request) => {
      await writeFile(request.path, "half");
      throw error;
    });
    receive("a");
    await saver().drain();
    expect(await data.leftovers()).toEqual([]);
    expect(store.objects.size).toBe(0);
  });

  it("downloads into a directory only the server can read", async () => {
    downloadMedia.mockImplementation(async (request) => {
      expect(path.dirname(request.path)).toBe(path.join(data.dir, "tmp-media"));
      expect((await stat(path.dirname(request.path))).mode & 0o777).toBe(0o700);
      return writes(BYTES)(request);
    });
    receive("a");
    await saver().drain();
    expect(savedKey("a")).not.toBeNull();
  });

  it("sweeps what a restart left behind", async () => {
    await mkdir(path.join(data.dir, "tmp-media"));
    await writeFile(path.join(data.dir, "tmp-media", "old.partial"), "x");
    await sweepMediaTmp(logger);
    expect(await data.leftovers()).toEqual([]);
  });

  it("makes the directory on a first start, without reporting an error", async () => {
    const error = vi.fn();
    await sweepMediaTmp({ error } as never);
    expect(error).not.toHaveBeenCalled();
    expect((await stat(path.join(data.dir, "tmp-media"))).isDirectory()).toBe(true);
  });

  it("fails each save with a clear error when the directory cannot be written", async () => {
    await chmod(data.dir, 0o500);
    const warn = vi.fn();
    receive("a");
    await sweepMediaTmp({ error: vi.fn() } as never);
    await saver({ logger: { warn } as never }).drain();
    await chmod(data.dir, 0o700);
    expect(warn.mock.calls[0]?.[0].err.message).toMatch(/tmp-media is not writable/);
    expect(downloadMedia).not.toHaveBeenCalled();
  });

  it("shares one download between the autosaver, download_media and transcription", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    downloadMedia.mockImplementation(async (request) => {
      await held;
      return writes(BYTES)(request);
    });
    receive("a");
    const msg = getMessageById("a", CHAT)!;
    const autosave = saver().drain();
    const tool = executeDownloadMedia(logger, {
      message_id: "a",
      chat_jid: CHAT,
      transcribe: false,
    });
    const transcription = fetchMedia(msg, {
      download: downloadMedia,
      logger,
      store: true,
      bytes: () => true,
    });
    release();
    await Promise.all([autosave, tool]);
    expect((await transcription).buffer).toEqual(BYTES);
    expect(downloadMedia).toHaveBeenCalledTimes(1);
    expect(store.objects.size).toBe(1);
    expect(await data.leftovers()).toEqual([]);
  });

  it("never stores a file with a wrong hash, whoever asks for it", async () => {
    downloadMedia.mockImplementation(writes(Buffer.from("other bytes")));
    receive("a");
    await expect(
      executeDownloadMedia(logger, { message_id: "a", chat_jid: CHAT, transcribe: false }),
    ).rejects.toThrow("does not match its hash");
    expect(store.objects.size).toBe(0);
    expect(await data.leftovers()).toEqual([]);
  });
});

describe("settings", () => {
  it("is on with a media store, off without one or when turned off, and a typo keeps it on", () => {
    expect(readMediaAutosaveEnv({ S3_ENABLED: "true" })).toEqual({
      enabled: true,
      maxBytes: Number.POSITIVE_INFINITY,
    });
    expect(readMediaAutosaveEnv({}).enabled).toBe(false);
    expect(readMediaAutosaveEnv({ S3_ENABLED: "true", MEDIA_AUTOSAVE: "OFF" }).enabled).toBe(false);
    expect(readMediaAutosaveEnv({ S3_ENABLED: "true", MEDIA_AUTOSAVE: "nope" }).enabled).toBe(true);
    expect(readMediaAutosaveEnv({ MEDIA_AUTOSAVE_MAX_MB: "5" }).maxBytes).toBe(5 * 1024 * 1024);
  });

  it.each([undefined, "", "0", "banana", "-5"])(
    "has no size limit when MEDIA_AUTOSAVE_MAX_MB is %j",
    (value) => {
      expect(readMediaAutosaveEnv({ MEDIA_AUTOSAVE_MAX_MB: value }).maxBytes).toBe(
        Number.POSITIVE_INFINITY,
      );
    },
  );
});

describe("a deleted file is not saved again by itself", () => {
  /** Save a message's file and then delete it. */
  async function saveAndDelete(id: string) {
    await saver().drain();
    markMediaDeleted(id, savedKey(id)!);
    downloadMedia.mockClear();
  }

  it("after a restart", async () => {
    const db = path.join(data.dir, "whatsapp.db");
    resetDatabase();
    initializeDatabase(db);
    receive("a");
    await saveAndDelete("a");
    resetDatabase();
    initializeDatabase(db);
    await saver().drain();
    expect(downloadMedia).not.toHaveBeenCalled();
  });

  it("after its chat is switched off and on", async () => {
    receive("a");
    await saveAndDelete("a");
    setMediaChatSave((address) => address === CHAT, false);
    setMediaChatSave((address) => address === CHAT, true);
    await saver().drain();
    expect(downloadMedia).not.toHaveBeenCalled();
  });

  it("when the same message arrives a second time", async () => {
    receive("a");
    await saveAndDelete("a");
    receive("a");
    await saver().drain();
    expect(downloadMedia).not.toHaveBeenCalled();
    expect(savedKey("a")).toBeNull();
  });

  it("but one asked for again is a saved file like any other", async () => {
    receive("a");
    await saveAndDelete("a");
    await executeDownloadMedia(logger, { message_id: "a", chat_jid: CHAT, transcribe: false });
    expect(savedKey("a")).not.toBeNull();
    expect(markOf("a")?.ended).toBeNull();
  });

  describe("when the two addresses of a person are merged", () => {
    const PN = "5531988881234@s.whatsapp.net";

    /** The same message under both, the copy that will be dropped deleted and transcribed. */
    async function twice() {
      receive("dup", { chat_jid: PN, sender: PN });
      await saver().drain();
      markMediaDeleted("dup", savedKey("dup", PN)!);
      downloadMedia.mockClear();
      saveMediaText({ id: "dup", chat_jid: PN }, { text: "said", model: "whisper" });
      receive("dup");
    }

    it("passes the mark and the text to the kept row, so it is not fetched again", async () => {
      await twice();
      mergeChatPair(PN, CHAT);
      await saver().drain();
      expect(markOf("dup")).toEqual({ key: null, ended: "deleted", text: "said" });
      expect(downloadMedia).not.toHaveBeenCalled();
    });

    it("leaves a kept row that holds its file as it is", async () => {
      await twice();
      getDb().run(sql`UPDATE messages SET media_object_key = 'k' WHERE chat_jid = ${CHAT}`);
      mergeChatPair(PN, CHAT);
      expect(markOf("dup")).toEqual({ key: "k", ended: null, text: null });
    });

    it("keeps the kept row's own mark and text", async () => {
      await twice();
      recordMediaSaveTry({ id: "dup", chat_jid: CHAT }, { attempts: 1, ended: "gone" });
      getDb().run(sql`UPDATE messages SET media_text = 'own' WHERE chat_jid = ${CHAT}`);
      mergeChatPair(PN, CHAT);
      expect(markOf("dup")).toEqual({ key: null, ended: "gone", text: "own" });
    });
  });
});
