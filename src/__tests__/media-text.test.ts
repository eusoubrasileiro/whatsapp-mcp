import { writeFile } from "node:fs/promises";
import type { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { downloadMedia, transcribeAudio, describeImage } = vi.hoisted(() => ({
  downloadMedia: vi.fn(),
  transcribeAudio: vi.fn(),
  describeImage: vi.fn(),
}));
vi.mock("../baileys/index.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../baileys/index.ts")>()),
  downloadMediaToFile: downloadMedia,
}));
vi.mock("../transcribe/preprocess.ts", () => ({ toFlacMono16k: async (b: Buffer) => b }));
vi.mock("../transcribe/whisper.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../transcribe/whisper.ts")>()),
  transcribeAudio,
}));
vi.mock("../describe/vision.ts", () => ({ describeImage }));

import pino from "pino";
import { executeDownloadMedia } from "../actions.ts";
import { getMessageById, initializeDatabase, searchMessages, storeMessage } from "../database.ts";
import { markMediaDeleted } from "../db/media-delete.ts";
import { formatDbMessageForJson } from "../formatters.ts";
import { transcribeOnce } from "../media-text.ts";
import { setStorageClient } from "../storage.ts";
import { NoSpeechError } from "../transcribe/whisper.ts";
import { socketState, transcribeMediaMessage } from "../whatsapp.ts";
import { tempData } from "./helpers/media.ts";

const CHAT = "111@lid";
const logger = pino({ level: "silent" });

function receive(id: string, type = "ptt", content = "[Audio]") {
  storeMessage({
    id,
    chat_jid: CHAT,
    sender: CHAT,
    content,
    timestamp: new Date("2026-12-27T12:00:00Z"),
    is_from_me: false,
    media_type: type,
    mimetype: type === "image" ? "image/jpeg" : "audio/ogg",
    media_key: "a2V5",
    direct_path: "/v/x",
  } as never);
}
const open = async (id: string, args = {}) => {
  const { content } = await executeDownloadMedia(logger, {
    message_id: id,
    chat_jid: CHAT,
    ...args,
  });
  return (content[0] as { text: string }).text;
};
const read = (id: string) => formatDbMessageForJson(getMessageById(id, CHAT)!) as any;

let data: ReturnType<typeof tempData>;
afterEach(() => data.remove());

beforeEach(() => {
  initializeDatabase(":memory:");
  process.env.S3_ENABLED = "true";
  const files = new Map<string, Buffer>();
  setStorageClient({
    putObject: async (_b: string, key: string, data: Readable) =>
      files.set(key, await buffer(data)),
    getObject: async (_b: string, key: string) => [files.get(key)],
    statObject: async (_b: string, key: string) => ({ size: files.get(key)?.length }),
  } as never);
  socketState.socket = {} as never;
  data = tempData();
  downloadMedia.mockReset().mockImplementation(async (_socket, _params, _logger, { path }) => {
    await writeFile(path, "bytes");
    return { bytes: 5 };
  });
  transcribeAudio
    .mockReset()
    .mockResolvedValue({ text: "O orçamento ficou pronto", model: "whisper", duration_s: 7 });
  describeImage.mockReset().mockResolvedValue({ text: "Uma nota fiscal", model: "vision" });
});

describe("a transcript is made once and kept", () => {
  it("is not paid for again by a second download_media", async () => {
    receive("a");
    const first = await open("a");
    const second = await open("a");
    expect(first).toContain("O orçamento ficou pronto");
    expect(second).toBe(first);
    expect(transcribeAudio).toHaveBeenCalledTimes(1);
  });

  it("is shared by webhooks, follow_chat and download_media, even at the same moment", async () => {
    receive("a");
    const msg = getMessageById("a", CHAT)!;
    const [x, y] = await Promise.all([
      transcribeMediaMessage(msg, logger),
      transcribeMediaMessage(msg, logger),
    ]);
    expect([x, y]).toEqual(["O orçamento ficou pronto", "O orçamento ficou pronto"]);
    expect(await open("a")).toContain("O orçamento ficou pronto");
    expect(transcribeAudio).toHaveBeenCalledTimes(1);
  });

  it("reads a voice note whose file was deleted without saving it again", async () => {
    receive("a");
    await open("a", { transcribe: false });
    markMediaDeleted("a", getMessageById("a", CHAT)!.media_object_key!);

    const text = await transcribeMediaMessage(getMessageById("a", CHAT)!, logger);

    expect(text).toBe("O orçamento ficou pronto");
    expect(getMessageById("a", CHAT)?.media_object_key).toBeNull();
  });

  it("sends the voice note's own bytes, for a webhook or follow_chat too", async () => {
    receive("a");
    await transcribeMediaMessage(getMessageById("a", CHAT)!, logger);
    expect(transcribeAudio.mock.calls[0]?.[0].buffer).toEqual(Buffer.from("bytes"));
  });

  it("reads in its own field, apart from typed text, and search finds what was said", async () => {
    receive("a");
    expect(read("a").media).not.toHaveProperty("transcription");
    await open("a");
    expect(read("a")).toMatchObject({
      content: "[Audio]",
      media: { transcription: "O orçamento ficou pronto" },
    });
    expect(searchMessages("orçamento").map((m) => m.id)).toEqual(["a"]);
    expect(searchMessages("nada disso")).toEqual([]);
  });

  it("remembers a silent voice note, and says so each time without sending it again", async () => {
    transcribeAudio.mockRejectedValue(new NoSpeechError("empty transcript"));
    receive("a");
    await expect(open("a")).rejects.toThrow(/no speech/i);
    await expect(open("a")).rejects.toThrow(/no speech/i);
    expect(await transcribeMediaMessage(getMessageById("a", CHAT)!, logger)).toBeNull();
    expect(transcribeAudio).toHaveBeenCalledTimes(1);
    expect(read("a").media).toMatchObject({ no_speech: true });
  });

  it("does not remember a failure of the service", async () => {
    transcribeAudio.mockRejectedValueOnce(new Error("HTTP 500"));
    receive("a");
    await expect(open("a")).rejects.toThrow("HTTP 500");
    expect(await open("a")).toContain("O orçamento ficou pronto");
  });

  it("survives the message being stored again", async () => {
    receive("a");
    await open("a");
    receive("a");
    expect(read("a").media.transcription).toBe("O orçamento ficou pronto");
  });
});

/** A FLAC that is only its STREAMINFO header: what says how long the audio is. */
function flacHeader(rate: number, samples: number, magic: string): Buffer {
  const flac = Buffer.alloc(42);
  flac.write(magic, 0);
  flac.writeUIntBE(rate << 4, 18, 3);
  flac.writeUInt32BE(samples, 22);
  return flac;
}

it.each([
  ["both", 16_000, 48_000, 3, "fLaC"],
  ["no sample count", 16_000, 0, undefined, "fLaC"],
  ["no rate", 0, 48_000, undefined, "fLaC"],
  ["another format's first bytes", 16_000, 48_000, undefined, "OggS"],
])("takes the length from a FLAC header with %s", async (_name, rate, samples, seconds, magic) => {
  transcribeAudio.mockResolvedValue({ text: "oi", model: "whisper" });
  receive("a");
  const made = await transcribeOnce(
    { id: "a", chat_jid: CHAT },
    async () => flacHeader(rate, samples, magic),
    logger,
  );
  expect(made.duration_s).toBe(seconds);
});

it("keeps an image description the same way", async () => {
  receive("p", "image", "[Image]");
  const first = await open("p", { describe: true });
  expect(await open("p", { describe: true })).toBe(first);
  expect(describeImage).toHaveBeenCalledTimes(1);
  expect(read("p").media).toMatchObject({ description: "Uma nota fiscal" });
  expect(searchMessages("nota fiscal").map((m) => m.id)).toEqual(["p"]);
});
