import { createCipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdtemp, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getMediaKeys } from "@whiskeysockets/baileys";
import pino from "pino";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { downloadMedia } from "../../baileys/media.ts";
import { downloadMediaToFile } from "../../baileys/media-to-file.ts";
import type { DownloadMediaParams } from "../../baileys/types.ts";

// A real HTTP server stands in for WhatsApp's file server; the encryption is the real one.
const mediaKey = new Uint8Array(32).fill(7);
const plain = Buffer.from("a voice note".repeat(5000));
const logger = pino({ level: "silent" });
const realFetch = globalThis.fetch;
let server: http.Server;
let answer: (res: http.ServerResponse) => void;
let asked: string[];
let dir: string;
let path: string;

const params: DownloadMediaParams = {
  mediaKey: Buffer.from(mediaKey).toString("base64"),
  directPath: "/v/x?oe=1",
  mediaType: "audio",
  messageId: "m1",
  chatJid: "1@s.whatsapp.net",
  fromMe: false,
};

async function encrypted(content: Buffer = plain): Promise<Buffer> {
  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, "audio");
  const aes = createCipheriv("aes-256-cbc", cipherKey, iv);
  const body = Buffer.concat([aes.update(content), aes.final()]);
  const mac = createHmac("sha256", macKey!).update(iv).update(body).digest().subarray(0, 10);
  return Buffer.concat([body, mac]);
}

/** A socket whose phone, asked to upload again, gives a new address. */
function phone(upload?: (message: any) => Promise<any>) {
  const updateMediaMessage = vi.fn(
    upload ??
      (async (message: any) => {
        message.message.audioMessage.directPath = "/v/fresh";
        return message;
      }),
  );
  return { updateMediaMessage } as any;
}

const download = (options: { askPhone?: boolean; signal?: AbortSignal } = {}, socket = phone()) =>
  downloadMediaToFile(socket, params, logger, { path, ...options });

/** Replaces the server with a `fetch` stub. */
function respond(response: () => unknown) {
  const spy = vi.fn(async (_url: string, _init: RequestInit) => response() as Response);
  vi.stubGlobal("fetch", spy);
  return spy;
}

/** A response whose body arrives in exactly these pieces. */
const inPieces = (pieces: Buffer[]) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const piece of pieces) controller.enqueue(new Uint8Array(piece));
        controller.close();
      },
    }),
  );

/** The server sends the start of the file and then nothing; resolves once it has. */
function stall(file: Buffer): Promise<void> {
  return new Promise((done) => {
    answer = (res) => {
      res.writeHead(200, { "content-length": file.length });
      res.write(file.subarray(0, 20_000), () => done());
    };
  });
}

/** Waits until the temporary file holds the first decrypted bytes. */
async function partialFile(): Promise<string> {
  return vi.waitFor(async () => {
    const [name = "none"] = (await readdir(dir)).filter((n) => n.endsWith(".partial"));
    expect((await stat(join(dir, name))).size).toBeGreaterThan(0);
    return name;
  });
}

const nothingLeft = async () => expect(await readdir(dir)).toEqual([]);

/** Moves the faked clock on until the download settles; the disk and the network stay real. */
async function passTime(download: Promise<unknown>, step: number): Promise<void> {
  let settled = false;
  const done = () => {
    settled = true;
  };
  download.then(done, done);
  while (!settled) {
    await vi.advanceTimersByTimeAsync(step);
    await new Promise((next) => setImmediate(next));
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "media-to-file-"));
  path = join(dir, "note.ogg");
  asked = [];
  server = http.createServer((_req, res) => answer(res));
  await new Promise<void>((done) => server.listen(0, done));
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    asked.push(url);
    return realFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, init);
  });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  server.closeAllConnections();
  server.close();
  await rm(dir, { recursive: true, force: true });
});

it.each([0, 1, 15, 16, 17, 64 * 1024 - 1, 64 * 1024, 64 * 1024 + 1, 5 * 1024 * 1024])(
  "writes the same bytes as downloadMedia returns, for %i bytes",
  async (size) => {
    const content = randomBytes(size);
    const file = await encrypted(content);
    answer = (res) => res.end(file);

    expect(await download()).toEqual({ bytes: size });
    const written = await readFile(path);
    expect(written.equals(content)).toBe(true);
    expect(written.equals(await downloadMedia(phone(), params, logger))).toBe(true);
    expect(await readdir(dir)).toEqual(["note.ogg"]);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  },
);

it.each([1, 3, 9, 10, 11, 17])(
  "puts the signature together when a piece ends %i bytes before the end",
  async (before) => {
    const file = await encrypted();
    const last = [...file.subarray(-before)].map((byte) => Buffer.of(byte));
    respond(() => inPieces([file.subarray(0, -before), ...last]));
    await download();
    expect((await readFile(path)).equals(plain)).toBe(true);
  },
);

it("writes under a private temporary name beside the path until the signature passed", async () => {
  const file = await encrypted();
  await writeFile(path, "the old file");
  const stalled = stall(file);
  const stop = new AbortController();
  const failure = expect(download({ signal: stop.signal })).rejects.toThrow("enough");
  await stalled;

  const name = await partialFile();
  expect(name.startsWith("note.ogg")).toBe(true);
  expect((await stat(join(dir, name))).mode & 0o777).toBe(0o600);
  expect(await readFile(path, "utf8")).toBe("the old file");

  stop.abort(new Error("enough"));
  await failure;
  expect(await readdir(dir)).toEqual(["note.ogg"]);
  expect(await readFile(path, "utf8")).toBe("the old file");

  answer = (res) => res.end(file);
  await download();
  expect((await readFile(path)).equals(plain)).toBe(true);
});

it("gives each of two calls for one path its own temporary file", async () => {
  const file = await encrypted();
  answer = (res) => res.end(file);
  await Promise.all([download(), download()]);
  expect((await readFile(path)).equals(plain)).toBe(true);
  expect(await readdir(dir)).toEqual(["note.ogg"]);
});

it.each([
  ["a cut file", (file: Buffer) => file.subarray(0, 16_010)],
  [
    "a changed signature",
    (file: Buffer) => Buffer.concat([file.subarray(0, -10), Buffer.alloc(10)]),
  ],
  ["another key's file", (file: Buffer) => randomBytes(file.length)],
  ["10 bytes", (file: Buffer) => file.subarray(-10)],
  ["an empty body", () => Buffer.alloc(0)],
])("rejects %s with the signature error, without asking the phone", async (_name, spoil) => {
  const file = spoil(await encrypted());
  answer = (res) => res.end(file);
  const socket = phone();
  await expect(download({}, socket)).rejects.toThrow(/signature/);
  expect(socket.updateMediaMessage).not.toHaveBeenCalled();
  await nothingLeft();
});

it("rejects when the connection drops halfway", async () => {
  const file = await encrypted();
  answer = (res) => {
    res.writeHead(200, { "content-length": file.length });
    res.write(file.subarray(0, 20_000));
    setTimeout(() => res.socket?.destroy(), 20);
  };
  const socket = phone();
  await expect(download({}, socket)).rejects.toThrow();
  expect(socket.updateMediaMessage).not.toHaveBeenCalled();
  await nothingLeft();
});

it("ends a download after 60 s without a byte", async () => {
  const stalled = stall(await encrypted());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const socket = phone();
  const running = download({}, socket);
  const failure = expect(running).rejects.toThrow(/timed out/);
  await stalled;
  await passTime(running, 1_000);
  await failure;
  expect(socket.updateMediaMessage).not.toHaveBeenCalled();
  await nothingLeft();
});

it("ends a download that is still trickling after 2 h", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const began = Date.now();
  respond(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            await new Promise((done) => setTimeout(done, 59_000));
            controller.enqueue(Uint8Array.of(1));
          },
        }),
      ),
  );
  const running = download();
  const failure = expect(running).rejects.toThrow(/timed out/);
  let settled = false;
  running.catch(() => {
    settled = true;
  });
  while (Date.now() - began < 2 * 60 * 60_000 - 60_000) {
    await vi.advanceTimersByTimeAsync(10_000);
    await new Promise((next) => setImmediate(next));
  }
  expect(settled).toBe(false);
  await passTime(running, 10_000);
  await failure;
  await nothingLeft();
});

const limit = 2.5 * 1024 ** 3;

it("refuses an announced size over 2.5 GiB before reading", async () => {
  const cancel = vi.fn();
  const pull = vi.fn();
  const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
  respond(() => new Response(body, { headers: { "content-length": String(limit + 1) } }));
  await expect(download()).rejects.toThrow("Media file is over the size limit");
  expect(pull).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledOnce();
  await nothingLeft();
});

it("stops reading once the body passes 2.5 GiB", async () => {
  const cancel = vi.fn(async () => {});
  // Only the length of the last piece is real: nobody may touch 2.5 GiB of memory in a test.
  const pieces = [new Uint8Array(1024), { length: limit }];
  const read = vi.fn(async () => ({ done: false, value: pieces.shift() }));
  respond(() => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    body: { getReader: () => ({ read, cancel }) },
  }));
  await expect(download()).rejects.toThrow("Media file is over the size limit");
  expect(read).toHaveBeenCalledTimes(2);
  expect(cancel).toHaveBeenCalledOnce();
  await nothingLeft();
});

const refusedWith = (status: number) => ({ output: { statusCode: status } });
const refuse =
  (status: number, headers: http.OutgoingHttpHeaders = {}) =>
  (res: http.ServerResponse) => {
    res.writeHead(status, headers).end();
  };

it.each([403, 404, 410])("asks the phone once after HTTP %i and downloads", async (status) => {
  const file = await encrypted();
  answer = (res) => {
    answer = (next) => next.end(file);
    refuse(status)(res);
  };
  const socket = phone();
  expect(await download({}, socket)).toEqual({ bytes: plain.length });
  expect(socket.updateMediaMessage).toHaveBeenCalledOnce();
  expect(asked).toEqual(["https://mmg.whatsapp.net/v/x?oe=1", "https://mmg.whatsapp.net/v/fresh"]);
});

it("asks the phone only once when the fresh address is refused too", async () => {
  answer = refuse(410);
  const socket = phone();
  await expect(download({}, socket)).rejects.toMatchObject(refusedWith(410));
  expect(socket.updateMediaMessage).toHaveBeenCalledOnce();
  expect(asked).toHaveLength(2);
  await nothingLeft();
});

it.each([403, 404, 410])("throws the first HTTP %i with askPhone false", async (status) => {
  answer = refuse(status);
  const socket = phone();
  await expect(download({ askPhone: false }, socket)).rejects.toMatchObject(refusedWith(status));
  expect(socket.updateMediaMessage).not.toHaveBeenCalled();
  expect(asked).toHaveLength(1);
  await nothingLeft();
});

it.each([302, 400, 429, 500, 503])("rejects HTTP %i at once, with its status", async (status) => {
  answer = refuse(status, { location: "/elsewhere", "retry-after": "30" });
  const socket = phone();
  await expect(download({}, socket)).rejects.toMatchObject(refusedWith(status));
  expect(socket.updateMediaMessage).not.toHaveBeenCalled();
  expect(asked).toHaveLength(1);
  await nothingLeft();
});

it("cancels the body of a refusal", async () => {
  const cancel = vi.fn();
  respond(() => new Response(new ReadableStream({ cancel }), { status: 403 }));
  await expect(download({ askPhone: false })).rejects.toMatchObject(refusedWith(403));
  expect(cancel).toHaveBeenCalledOnce();
});

it("passes the phone's refusal to the caller unchanged", async () => {
  answer = refuse(410);
  const gone = new Error("Failed to re-upload media (2)");
  const socket = phone(() => Promise.reject(gone));
  await expect(download({}, socket)).rejects.toBe(gone);
  await nothingLeft();
});

it("gives the phone 60 s to answer", async () => {
  answer = refuse(410);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const socket = phone(() => new Promise(() => {}));
  const running = download({}, socket);
  const failure = expect(running).rejects.toThrow(/timed out/);
  await passTime(running, 1_000);
  await failure;
  expect(socket.updateMediaMessage).toHaveBeenCalledOnce();
  await nothingLeft();
});

it("ends the wait for the phone on an abort", async () => {
  answer = refuse(410);
  const socket = phone(() => new Promise(() => {}));
  const stop = new AbortController();
  const reason = new Error("shutting down");
  const failure = expect(download({ signal: stop.signal }, socket)).rejects.toBe(reason);
  await vi.waitFor(() => expect(socket.updateMediaMessage).toHaveBeenCalled());
  stop.abort(reason);
  await failure;
  await nothingLeft();
});

it("stops on an abort, without asking the phone", async () => {
  const stalled = stall(await encrypted());
  const stop = new AbortController();
  const reason = new Error("shutting down");
  const socket = phone();
  const failure = expect(download({ signal: stop.signal }, socket)).rejects.toBe(reason);
  await stalled;
  await partialFile();
  stop.abort(reason);
  await failure;
  expect(socket.updateMediaMessage).not.toHaveBeenCalled();
  await nothingLeft();
});

it("requests nothing when the signal is already aborted", async () => {
  const reason = new Error("too late");
  await expect(download({ signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  expect(asked).toEqual([]);
  await nothingLeft();
});

it("rejects with the file system's error when the directory is missing", async () => {
  const file = await encrypted();
  answer = (res) => res.end(file);
  path = join(dir, "missing", "note.ogg");
  const socket = phone();
  await expect(download({}, socket)).rejects.toMatchObject({ code: "ENOENT" });
  expect(socket.updateMediaMessage).not.toHaveBeenCalled();
  await nothingLeft();
});

it("rejects with the file system's error when the disk is full", async () => {
  const file = await encrypted();
  answer = (res) => res.end(file);
  const probe = await open(join(dir, "probe"), "w");
  const full = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  vi.spyOn(Object.getPrototypeOf(probe), "writeFile").mockRejectedValue(full);
  await probe.close();
  await rm(join(dir, "probe"));

  const socket = phone();
  await expect(download({}, socket)).rejects.toBe(full);
  expect(socket.updateMediaMessage).not.toHaveBeenCalled();
  await nothingLeft();
});

it("never requests a host outside WhatsApp", async () => {
  const socket = phone();
  const foreign = { ...params, directPath: "//evil.example/x", mediaUrl: "https://evil.example/x" };
  await expect(downloadMediaToFile(socket, foreign, logger, { path })).rejects.toThrow(/WhatsApp/);
  expect(asked).toEqual([]);
  expect(socket.updateMediaMessage).not.toHaveBeenCalled();
  await nothingLeft();
});

it("keeps memory flat for a 300 MB file", { timeout: 120_000 }, async () => {
  const piece = randomBytes(1024 * 1024);
  const pieces = 300;
  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, "audio");
  const serve = async (res: http.ServerResponse) => {
    const aes = createCipheriv("aes-256-cbc", cipherKey, iv);
    const mac = createHmac("sha256", macKey!).update(iv);
    const send = async (bytes: Buffer) => {
      mac.update(bytes);
      if (!res.write(bytes)) await once(res, "drain");
    };
    for (let i = 0; i < pieces; i++) await send(aes.update(piece));
    await send(aes.final());
    res.end(mac.digest().subarray(0, 10));
  };
  answer = (res) => void serve(res);

  const before = process.memoryUsage.rss();
  let peak = before;
  const sample = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage.rss());
  }, 5);
  try {
    expect(await download()).toEqual({ bytes: pieces * piece.length });
  } finally {
    clearInterval(sample);
  }
  expect(peak - before).toBeLessThan(100 * 1024 * 1024);

  const expected = createHash("sha256");
  for (let i = 0; i < pieces; i++) expected.update(piece);
  const written = createHash("sha256");
  for await (const chunk of createReadStream(path)) written.update(chunk);
  expect(written.digest("hex")).toBe(expected.digest("hex"));
});
