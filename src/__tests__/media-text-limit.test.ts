/** A file over 100 MiB is saved like any other, and is never read into memory or sent to a model. */
import { truncate, writeFile } from "node:fs/promises";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { downloadMedia, transcribeAudio, describeImage, preprocess, readFile } = vi.hoisted(() => ({
  downloadMedia: vi.fn(),
  transcribeAudio: vi.fn(),
  describeImage: vi.fn(),
  preprocess: vi.fn(),
  readFile: vi.fn(),
}));
vi.mock("../whatsapp.ts", () => ({ downloadMedia, socketState: { socket: null } }));
vi.mock("../transcribe/preprocess.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../transcribe/preprocess.ts")>()),
  toFlacMono16k: preprocess,
}));
vi.mock("../transcribe/whisper.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../transcribe/whisper.ts")>()),
  transcribeAudio,
}));
vi.mock("../describe/vision.ts", () => ({ describeImage }));
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  readFile,
}));

import { executeDownloadMedia } from "../actions.ts";
import { createAudioAutotranscribe } from "../audio-autotranscribe.ts";
import { getMessageById, initializeDatabase, resetDatabase, storeMessage } from "../database.ts";
import { createMediaAutosave } from "../media-autosave.ts";
import { resetStorageClient, setStorageClient } from "../storage.ts";
import { tempData } from "./helpers/media.ts";
import { mediaMessage } from "./helpers/media-message.ts";

const CHAT = "111@lid";
const NOW = new Date("2026-12-27T12:00:00Z");
const SIZE = 100 * 1024 * 1024 + 1;
const logger = pino({ level: "silent" });

let data: ReturnType<typeof tempData>;
const getObject = vi.fn();

/** A file of the given size that takes no disk space. */
const sparse = async ({ path: target }: { path: string }) => {
  await writeFile(target, "");
  await truncate(target, SIZE);
  return { ext: "bin" };
};

function receive(id: string, type: string) {
  storeMessage(
    mediaMessage(id, CHAT, Buffer.alloc(0), NOW, {
      media_type: type,
      mimetype: type === "image" ? "image/jpeg" : "audio/ogg",
      file_length: SIZE,
      file_sha256: null,
    }),
  );
}
const open = async (id: string, args = {}) => {
  const { content } = await executeDownloadMedia(logger, {
    message_id: id,
    chat_jid: CHAT,
    ...args,
  });
  return content;
};
const save = () =>
  createMediaAutosave({
    download: downloadMedia,
    logger,
    maxBytes: Number.POSITIVE_INFINITY,
    isConnected: () => true,
    freeBytes: async () => Number.POSITIVE_INFINITY,
    now: () => NOW,
    backlogPauseMs: 0,
  }).drain();
const transcriber = () => createAudioAutotranscribe({ logger, maxHours: 40, now: () => NOW });

function nothingWasRead() {
  expect(readFile).not.toHaveBeenCalled();
  expect(getObject).not.toHaveBeenCalled();
  expect(preprocess).not.toHaveBeenCalled();
  expect(transcribeAudio).not.toHaveBeenCalled();
  expect(describeImage).not.toHaveBeenCalled();
}

beforeEach(() => {
  initializeDatabase(":memory:");
  data = tempData();
  downloadMedia.mockReset().mockImplementation(sparse);
  for (const mock of [transcribeAudio, describeImage, preprocess, readFile, getObject]) {
    mock.mockReset();
  }
  const sizes = new Map<string, number>();
  const take = async (key: string, body: AsyncIterable<Buffer> | Buffer) => {
    let size = 0;
    if (Buffer.isBuffer(body)) size = body.length;
    else for await (const chunk of body) size += chunk.length;
    sizes.set(key, (sizes.get(key) ?? 0) + size);
  };
  setStorageClient({
    putObject: (_b: string, key: string, body: Buffer) => take(key, body),
    initiateNewMultipartUpload: async (_b: string, key: string) => key,
    uploadPart: async (part: { uploadID: string; partNumber: number }, payload: Buffer) => {
      await take(part.uploadID, payload);
      return { etag: "e", part: part.partNumber };
    },
    completeMultipartUpload: async () => {},
    abortMultipartUpload: async () => {},
    statObject: async (_b: string, key: string) => ({ size: sizes.get(key) }),
    getObject,
  } as never);
});
afterEach(() => {
  resetDatabase();
  resetStorageClient();
  data.remove();
});

describe("a file over 100 MiB", () => {
  it("is saved on arrival and not transcribed, once and for all", async () => {
    receive("a", "ptt");
    await save();
    expect(getMessageById("a", CHAT)?.media_object_key).toBeTruthy();

    const warn = vi.fn();
    const s = createAudioAutotranscribe({
      logger: { warn, error: vi.fn() } as never,
      maxHours: 40,
      now: () => NOW,
    });
    await s.drain();
    await s.drain();
    await transcriber().drain();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0].err.message).toMatch(/100 MiB/);
    nothingWasRead();
  });

  it.each([
    ["ptt", {}],
    ["image", { describe: true }],
  ])("gets its link and the reason from download_media (%s)", async (type, args) => {
    receive("a", type);
    for (const content of [await open("a", args), await open("a", args)]) {
      expect(JSON.stringify(content)).toMatch(/over 100 MiB/);
      expect(content.map((block) => block.type)).toEqual(["text", "resource_link", "text"]);
    }
    expect(getMessageById("a", CHAT)?.media_object_key).toBeTruthy();
    expect(downloadMedia).toHaveBeenCalledTimes(1);
    nothingWasRead();
  });
});
