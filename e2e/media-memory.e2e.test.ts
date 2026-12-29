import { createCipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getMediaKeys } from "@whiskeysockets/baileys";
import pino from "pino";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  getMessageById,
  initializeDatabase,
  resetDatabase,
  storeMessage,
} from "../src/database.ts";
import { fetchMedia } from "../src/media-fetch.ts";
import { type MediaStorageClient, putMedia, setStorageClient } from "../src/storage.ts";
import { downloadMedia, socketState } from "../src/whatsapp.ts";
import { devS3, dropBucket, uniqueBucket } from "./support/s3.ts";

/**
 * A 200 MB file goes from WhatsApp's server to the store without ever being in memory. WhatsApp
 * is a `fetch` that makes the encrypted file as it is read; the download, the decryption, the
 * temporary file and the storage client are the real ones, and the store is the dev RustFS
 * (`pnpm test:e2e:deps`).
 */

const MIB = 1024 * 1024;
const BLOCKS = 200;
const block = randomBytes(MIB);
const mediaKey = randomBytes(32);
const bucket = uniqueBucket("e2e-memory");
const data = mkdtempSync(path.join(tmpdir(), "wa-memory-"));

/** The plaintext is one random block, numbered, so that no two parts of the file are equal. */
function* plaintext() {
  for (let i = 0; i < BLOCKS; i++) {
    const numbered = Buffer.from(block);
    numbered.writeUInt32BE(i);
    yield numbered;
  }
}

async function encryptedResponse(): Promise<Response> {
  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, "document");
  const aes = createCipheriv("aes-256-cbc", cipherKey, iv);
  const mac = createHmac("sha256", macKey as Uint8Array).update(iv);
  const blocks = plaintext();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const { value, done } = blocks.next();
      const piece = done ? aes.final() : aes.update(value);
      mac.update(piece);
      controller.enqueue(piece);
      if (done) {
        controller.enqueue(mac.digest().subarray(0, 10));
        controller.close();
      }
    },
  });
  return new Response(body);
}

beforeAll(() => {
  vi.stubEnv("WHATSAPP_MCP_DATA_DIR", data);
  vi.stubEnv("S3_BUCKET", bucket);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  socketState.socket = null;
  resetDatabase();
  rmSync(data, { recursive: true, force: true });
  await dropBucket(devS3(), bucket);
});

it("stores a 200 MB file while memory grows by less than 100 MB", async () => {
  await devS3().makeBucket(bucket, "us-east-1");
  const whole = createHash("sha256");
  for (const piece of plaintext()) whole.update(piece);
  const sha256 = whole.digest("base64");

  initializeDatabase(":memory:");
  storeMessage({
    id: "big",
    chat_jid: "1@lid",
    sender: "1@lid",
    content: "[Document]",
    timestamp: new Date(),
    is_from_me: false,
    media_type: "document",
    mimetype: "application/octet-stream",
    media_key: mediaKey.toString("base64"),
    direct_path: "/v/big",
    file_length: BLOCKS * MIB,
    file_sha256: sha256,
  } as never);
  socketState.socket = {} as never;
  vi.stubGlobal("fetch", encryptedResponse);

  const before = process.memoryUsage.rss();
  let peak = before;
  const sample = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage.rss());
  }, 5);
  const got = await fetchMedia(getMessageById("big", "1@lid") as never, {
    download: downloadMedia,
    logger: pino({ level: "silent" }),
    store: true,
  }).finally(() => clearInterval(sample));
  peak = Math.max(peak, process.memoryUsage.rss());

  expect(got.storeError).toBeUndefined();
  expect((peak - before) / MIB).toBeLessThan(100);
  const stored = createHash("sha256");
  for await (const chunk of await devS3().getObject(bucket, got.stored?.key as string)) {
    stored.update(chunk);
  }
  expect(stored.digest("base64")).toBe(sha256);
  expect(await readdir(path.join(data, "tmp-media"))).toEqual([]);
}, 120_000);

it("leaves no object and no unfinished parts when an upload is cut", async () => {
  const client = devS3();
  const uploadPart = client.uploadPart.bind(client);
  client.uploadPart = async (part, payload) => {
    if (part.partNumber === 2) throw new Error("upload cut");
    return uploadPart(part, payload);
  };
  setStorageClient(client as unknown as MediaStorageClient);
  const file = path.join(data, "cut");
  writeFileSync(file, randomBytes(9 * MIB));

  await expect(
    putMedia({ chatJid: "2@lid", messageId: "cut", ext: "bin", mimetype: "a/b", path: file }),
  ).rejects.toThrow("upload cut");

  const left: unknown[] = [];
  for await (const upload of client.listIncompleteUploads(bucket, "t/default/2@lid", true)) {
    left.push(upload);
  }
  for await (const object of client.listObjectsV2(bucket, "t/default/2@lid", true)) {
    left.push(object);
  }
  expect(left).toEqual([]);
});
