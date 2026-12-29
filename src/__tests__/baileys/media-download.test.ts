import { createCipheriv, createHmac } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { getMediaKeys } from "@whiskeysockets/baileys";
import pino from "pino";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { downloadMedia } from "../../baileys/media.ts";
import { downloadMessageMedia } from "../../baileys/media-download.ts";

// A real HTTP server stands in for WhatsApp's file server; the encryption is the real one.
const mediaKey = new Uint8Array(32).fill(7);
const plain = Buffer.from("a voice note".repeat(5000));
const realFetch = globalThis.fetch;
let server: http.Server;
let answer: (res: http.ServerResponse) => void;
let askedFor: string;

async function encrypted(type: "audio" | "document" | "video" = "audio"): Promise<Buffer> {
  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, type);
  const aes = createCipheriv("aes-256-cbc", cipherKey, iv);
  const body = Buffer.concat([aes.update(plain), aes.final()]);
  const mac = createHmac("sha256", macKey!).update(iv).update(body).digest().subarray(0, 10);
  return Buffer.concat([body, mac]);
}
const message = (url?: string) => ({
  message: { audioMessage: { mediaKey, directPath: "/v/x?oe=1", url } },
});

beforeEach(async () => {
  server = http.createServer((_req, res) => answer(res));
  await new Promise<void>((done) => server.listen(0, done));
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    askedFor = url;
    return realFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, init);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  server.close();
});

it("downloads and decrypts a file", async () => {
  const file = await encrypted();
  answer = (res) => res.end(file);
  expect(await downloadMessageMedia(message())).toEqual(plain);
  expect(askedFor).toBe("https://mmg.whatsapp.net/v/x?oe=1");
  await downloadMessageMedia(message("https://media-gru1-1.cdn.whatsapp.net/old"));
  expect(askedFor).toBe("https://media-gru1-1.cdn.whatsapp.net/v/x?oe=1");
});

/** A message with any address a sender could put in it. */
const addressed = (directPath?: string, url?: string) => ({
  message: { audioMessage: { mediaKey, directPath, url } },
});

/** Replaces the server with a plain `fetch` stub, so every request made is recorded. */
function recordRequests(respond: () => Response) {
  const spy = vi.fn(async (_url: string, _init: RequestInit) => respond());
  vi.stubGlobal("fetch", spy);
  return spy;
}

it("never requests a host outside WhatsApp", async () => {
  const file = await encrypted();
  const spy = recordRequests(() => new Response(new Uint8Array(file)));
  for (const url of [
    "https://evil.example/x",
    "https://evilwhatsapp.net/x",
    "https://mmg.whatsapp.net.evil.example/x",
    "https://mmg.whatsapp.net@evil.example/x",
    "http://mmg.whatsapp.net/x",
    "not a url",
  ]) {
    await expect(downloadMessageMedia(addressed(undefined, url))).rejects.toThrow(/WhatsApp/);
  }
  expect(spy).not.toHaveBeenCalled();

  // With a direct path, a foreign host is replaced by WhatsApp's own.
  await downloadMessageMedia(message("https://evil.example/old"));
  expect(spy.mock.calls.map(([url]) => url)).toEqual(["https://mmg.whatsapp.net/v/x?oe=1"]);

  await downloadMessageMedia(addressed(undefined, "https://whatsapp.net/x"));
  expect(spy.mock.lastCall?.[0]).toBe("https://whatsapp.net/x");
});

it("refuses a direct path that names another host", async () => {
  const file = await encrypted();
  const spy = recordRequests(() => new Response(new Uint8Array(file)));
  for (const directPath of ["//evil.example/x", "@evil.example/x", ".evil.example/x"]) {
    await expect(downloadMessageMedia(addressed(directPath))).rejects.toThrow(/WhatsApp/);
    await expect(
      downloadMessageMedia(addressed(directPath, "https://evil.example/x")),
    ).rejects.toThrow(/WhatsApp/);
  }
  expect(spy).not.toHaveBeenCalled();

  await downloadMessageMedia(addressed("//evil.example/x", "https://mmg.whatsapp.net/real"));
  expect(spy.mock.lastCall?.[0]).toBe("https://mmg.whatsapp.net/real");
});

it("does not follow a redirect", async () => {
  const file = await encrypted();
  answer = (res) => {
    answer = (next) => next.end(file);
    res.writeHead(302, { location: "/elsewhere" }).end();
  };
  await expect(downloadMessageMedia(message())).rejects.toThrow(/fetch failed/);
});

it("stops a file over the size limit", async () => {
  const limit = 512 * 1024 * 1024;
  const chunk = new Uint8Array(1024 * 1024); // the same memory each time
  let sent = 0;
  const cancel = vi.fn();
  const endless = () =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += chunk.length;
        controller.enqueue(chunk);
      },
      cancel,
    });

  recordRequests(() => new Response(endless()));
  await expect(downloadMessageMedia(message())).rejects.toThrow(/size limit/);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(sent).toBeLessThanOrEqual(limit + 3 * chunk.length);

  // An announced size is refused before the body is read.
  sent = 0;
  const headers = { "content-length": String(limit + 1) };
  recordRequests(() => new Response(endless(), { headers }));
  await expect(downloadMessageMedia(message())).rejects.toThrow(/size limit/);
  expect(cancel).toHaveBeenCalledTimes(2);
  expect(sent).toBeLessThanOrEqual(chunk.length);
});

it("rejects when the connection drops halfway, instead of ending the process", async () => {
  const file = await encrypted();
  answer = (res) => {
    res.writeHead(200, { "content-length": file.length });
    res.write(file.subarray(0, 20_000));
    setTimeout(() => res.socket?.destroy(), 20);
  };
  await expect(downloadMessageMedia(message())).rejects.toThrow();
});

it("rejects a file that was cut or changed", async () => {
  const file = await encrypted();
  answer = (res) => res.end(file.subarray(0, 16_010));
  await expect(downloadMessageMedia(message())).rejects.toThrow(/signature/);
});

it("downloads media that follows a key-distribution entry", async () => {
  const file = await encrypted();
  answer = (res) => res.end(file);
  const { audioMessage } = message().message;
  const inGroup = { senderKeyDistributionMessage: { groupId: "1@g.us" }, audioMessage };
  expect(await downloadMessageMedia({ message: inGroup })).toEqual(plain);
});

it("downloads a document wrapped with a caption", async () => {
  const file = await encrypted("document");
  answer = (res) => res.end(file);
  const documentMessage = { mediaKey, directPath: "/v/x?oe=1", caption: "the contract" };
  const wrapped = { documentWithCaptionMessage: { message: { documentMessage } } };
  expect(await downloadMessageMedia({ message: wrapped })).toEqual(plain);
});

it("downloads a video note with the video keys", async () => {
  const file = await encrypted("video");
  answer = (res) => res.end(file);
  const ptvMessage = { mediaKey, directPath: "/v/x?oe=1" };
  expect(await downloadMessageMedia({ message: { ptvMessage } })).toEqual(plain);
});

it.each([
  ["no content", null],
  ["text", { conversation: "hi" }],
  ["a wrapper around text", { ephemeralMessage: { message: { conversation: "hi" } } }],
  [
    "a type that is not media, even with a key",
    { productMessage: { mediaKey, directPath: "/v/x" } },
  ],
])("rejects a message with %s", async (_name, content) => {
  await expect(downloadMessageMedia({ message: content })).rejects.toThrow(
    "Message has no downloadable media",
  );
});

it("a stalled download fails at the time limit", async () => {
  const file = await encrypted();
  const stalled = new Promise<void>((done) => {
    answer = (res) => {
      res.writeHead(200, { "content-length": file.length });
      res.write(file.subarray(0, 20_000));
      done();
    };
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const failure = expect(downloadMessageMedia(message())).rejects.toThrow(/timed out/);
    await stalled;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await failure;
  } finally {
    vi.useRealTimers();
    server.closeAllConnections();
  }
});

it("passes the phone's answer that the file is gone to the caller unchanged", async () => {
  answer = (res) => res.writeHead(410).end();
  const gone = Object.assign(new Error("Failed to re-upload media (2)"), { data: { code: "2" } });
  const socket = { updateMediaMessage: vi.fn().mockRejectedValue(gone) } as any;
  const download = downloadMedia(
    socket,
    {
      mediaKey: Buffer.from(mediaKey).toString("base64"),
      directPath: "/v/x?oe=1",
      mediaType: "audio",
      messageId: "m1",
      chatJid: "1@s.whatsapp.net",
      fromMe: false,
    },
    pino({ level: "silent" }),
  );
  await expect(download).rejects.toBe(gone);
});

it("reports the status of an expired file", async () => {
  answer = (res) => res.writeHead(410).end();
  await expect(downloadMessageMedia(message())).rejects.toMatchObject({
    output: { statusCode: 410 },
  });
});
