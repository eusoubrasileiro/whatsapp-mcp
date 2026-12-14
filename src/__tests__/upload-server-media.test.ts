import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetMediaLinkSecret, signMediaKey } from "../media-link.ts";
import { createUploadServer, type UploadServerOptions } from "../upload-server.ts";

type GetMediaFn = NonNullable<UploadServerOptions["getMedia"]>;

const KEY = "t/default/5500000000000@s.whatsapp.net/ABC123.jpg";
const BYTES = Buffer.from("jpeg-bytes");

async function start(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("upload server: signed media route", () => {
  let server: Server;
  let base: string;
  let getMedia: ReturnType<typeof vi.fn<GetMediaFn>>;
  const savedSecret = process.env.MEDIA_LINK_SECRET;

  const signedPath = (key: string, ttlS = 60) => {
    const { exp, sig } = signMediaKey(key, { ttlS });
    return `/media/${key}?exp=${exp}&sig=${sig}`;
  };

  beforeEach(async () => {
    process.env.MEDIA_LINK_SECRET = "m".repeat(32);
    resetMediaLinkSecret();
    getMedia = vi.fn<GetMediaFn>(async (key) => (key === KEY ? Readable.from([BYTES]) : null));
    server = createUploadServer(pino({ level: "silent" }), {
      putUpload: vi.fn(),
      getMedia,
      authToken: "secret-token",
    });
    base = await start(server);
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (savedSecret === undefined) delete process.env.MEDIA_LINK_SECRET;
    else process.env.MEDIA_LINK_SECRET = savedSecret;
    resetMediaLinkSecret();
  });

  it("serves the object for a signed, unexpired link, without the Bearer token", async () => {
    const res = await fetch(`${base}${signedPath(KEY)}`);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await res.arrayBuffer()).equals(BYTES)).toBe(true);
    expect(getMedia).toHaveBeenCalledWith(KEY);
  });

  it("serves a link whose path was percent-encoded on the way", async () => {
    const encoded = signedPath(KEY).replace("@", "%40");
    const res = await fetch(`${base}${encoded}`);

    expect(res.status).toBe(200);
  });

  it("refuses the bare key, as the public bucket used to serve it", async () => {
    const res = await fetch(`${base}/media/${KEY}`);

    expect(res.status).toBe(403);
    expect(getMedia).not.toHaveBeenCalled();
  });

  it("refuses an expired link", async () => {
    const { exp, sig } = signMediaKey(KEY, { ttlS: 60, nowMs: Date.now() - 120_000 });
    const res = await fetch(`${base}/media/${KEY}?exp=${exp}&sig=${sig}`);

    expect(res.status).toBe(403);
    expect(getMedia).not.toHaveBeenCalled();
  });

  it("refuses one key's signature on another key", async () => {
    const { exp, sig } = signMediaKey(KEY, { ttlS: 60 });
    const other = "t/default/5500000000000@s.whatsapp.net/OTHER.jpg";
    const res = await fetch(`${base}/media/${other}?exp=${exp}&sig=${sig}`);

    expect(res.status).toBe(403);
    expect(getMedia).not.toHaveBeenCalled();
  });

  it("refuses dot segments even when they are signed", async () => {
    const res = await fetch(`${base}${signedPath("t/default/%2E%2E/x.jpg")}`);

    expect(res.status).toBe(403);
    expect(getMedia).not.toHaveBeenCalled();
  });

  it("answers 404 for a signed link to an object that is gone", async () => {
    const res = await fetch(`${base}${signedPath("t/default/x/missing.jpg")}`);

    expect(res.status).toBe(404);
  });

  it("allows only GET and HEAD", async () => {
    const res = await fetch(`${base}${signedPath(KEY)}`, { method: "POST", body: "x" });
    const head = await fetch(`${base}${signedPath(KEY)}`, { method: "HEAD" });

    expect(res.status).toBe(405);
    expect(head.status).toBe(200);
  });

  it("leaves /upload behind the Bearer token", async () => {
    const res = await fetch(`${base}/upload`, { method: "POST", body: "x" });

    expect(res.status).toBe(401);
  });

  it("has no media route when no reader is given", async () => {
    const plain = createUploadServer(pino({ level: "silent" }), { putUpload: vi.fn() });
    const plainBase = await start(plain);
    try {
      const res = await fetch(`${plainBase}${signedPath(KEY)}`);
      expect(res.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => plain.close(() => resolve()));
    }
  });
});
