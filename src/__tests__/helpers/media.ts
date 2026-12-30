/** A downloader, a media store and a data directory for the tests that move media. */
import { mkdtempSync, rmSync } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { vi } from "vitest";
import type { MediaDownloader } from "../../media-fetch.ts";

/** What a downloader does: write the file where it is told to. */
export const writes =
  (bytes: Buffer, ext = "ogg"): MediaDownloader =>
  async ({ path: target }) => {
    await writeFile(target, bytes);
    return { ext };
  };

/** A data directory of its own, so a test can tell what was left in `tmp-media`. */
export function tempData() {
  const dir = mkdtempSync(path.join(tmpdir(), "wa-media-test-"));
  vi.stubEnv("WHATSAPP_MCP_DATA_DIR", dir);
  return {
    dir,
    leftovers: (): Promise<string[]> => readdir(path.join(dir, "tmp-media")).catch(() => []),
    remove() {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A store in memory: an object exists only once a whole upload of it was taken. */
export function memoryStore() {
  const objects = new Map<string, Buffer>();
  const unfinished = new Map<string, Buffer[]>();
  const faults = { down: false, cutAtPart: 0 };
  const up = () => {
    if (faults.down) throw new Error("store is down");
  };
  const client = {
    async putObject(_bucket: string, key: string, data: Buffer | Readable) {
      const chunks: Buffer[] = [];
      if (Buffer.isBuffer(data)) chunks.push(data);
      else for await (const chunk of data) chunks.push(chunk);
      up();
      objects.set(key, Buffer.concat(chunks));
    },
    async initiateNewMultipartUpload(_bucket: string, key: string) {
      up();
      unfinished.set(key, []);
      return key;
    },
    async uploadPart(part: { uploadID: string; partNumber: number }, payload: Buffer) {
      up();
      if (part.partNumber === faults.cutAtPart) throw new Error("upload cut");
      // Copied: the sender may use the same memory for the next part.
      unfinished.get(part.uploadID)?.push(Buffer.from(payload));
      return { etag: `e${part.partNumber}`, part: part.partNumber, key: part.uploadID };
    },
    async completeMultipartUpload(_bucket: string, key: string) {
      up();
      objects.set(key, Buffer.concat(unfinished.get(key) ?? []));
      unfinished.delete(key);
    },
    async removeObject(_bucket: string, key: string) {
      up();
      objects.delete(key);
    },
    async abortMultipartUpload(_bucket: string, key: string) {
      unfinished.delete(key);
    },
  };
  return { client: client as never, objects, unfinished, faults };
}
