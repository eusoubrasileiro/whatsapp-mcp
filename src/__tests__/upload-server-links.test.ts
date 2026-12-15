import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUploadLinkStore, type UploadLinkStore } from "../upload-links.ts";
import { createUploadServer, type UploadServerOptions } from "../upload-server.ts";

type PutUploadFn = UploadServerOptions["putUpload"];

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32, 0x41),
]);
const STORED = "http://localhost:9000/amiticia-media/t/default/uploads/u.png";

describe("upload server, one-time links", () => {
  let server: Server;
  let base: string;
  let links: UploadLinkStore;
  let putUpload: ReturnType<typeof vi.fn<PutUploadFn>>;
  let errors: unknown[];

  beforeEach(async () => {
    links = createUploadLinkStore();
    putUpload = vi.fn<PutUploadFn>(async ({ ext }) => ({
      key: `t/default/uploads/u.${ext}`,
      url: STORED,
    }));
    errors = [];
    const logger = pino({ level: "silent" });
    logger.error = ((obj: unknown) => errors.push(obj)) as typeof logger.error;
    server = createUploadServer(logger, {
      putUpload,
      authToken: "line-key",
      acceptsAppKey: (given) => given === "app-key",
      links,
      maxBytes: 1024,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const linkUrl = (token: string) => `${base}/upload?t=${token}`;

  it("takes one upload without a key, then stands for the stored file", async () => {
    const { token } = links.issue();
    const res = await fetch(linkUrl(token), { method: "POST", body: PNG });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      url: STORED,
      key: "t/default/uploads/u.png",
      mimetype: "image/png",
      size: PNG.length,
    });
    expect(links.stateOf(token)).toEqual({
      state: "uploaded",
      file: {
        url: STORED,
        key: "t/default/uploads/u.png",
        mimetype: "image/png",
        size: PNG.length,
      },
    });

    const again = await fetch(linkUrl(token), { method: "POST", body: PNG });
    expect(again.status).toBe(410);
    expect(await again.text()).toBe("this upload link was already used or has expired");
    expect(putUpload).toHaveBeenCalledTimes(1);
  });

  it("refuses a link it never issued", async () => {
    const res = await fetch(linkUrl("x".repeat(43)), { method: "POST", body: PNG });
    expect(res.status).toBe(410);
    expect(putUpload).not.toHaveBeenCalled();
  });

  it("opens the link again when the upload is refused", async () => {
    const { token } = links.issue();
    const empty = await fetch(linkUrl(token), { method: "POST", body: Buffer.alloc(0) });
    expect(empty.status).toBe(400);
    const junk = await fetch(linkUrl(token), { method: "POST", body: Buffer.from("plain text") });
    expect(junk.status).toBe(415);
    const big = await fetch(linkUrl(token), { method: "POST", body: Buffer.alloc(2048, 1) });
    expect(big.status).toBe(413);
    expect(links.stateOf(token)).toEqual({ state: "open" });
    const ok = await fetch(linkUrl(token), { method: "POST", body: PNG });
    expect(ok.status).toBe(200);
  });

  it("opens the link again when storing fails, and logs without the link", async () => {
    putUpload.mockRejectedValueOnce(new Error("bucket down"));
    const { token } = links.issue();
    const res = await fetch(linkUrl(token), { method: "POST", body: PNG });
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("internal error");
    expect(links.stateOf(token)).toEqual({ state: "open" });
    expect(JSON.stringify(errors)).not.toContain(token);
    expect(errors).toHaveLength(1);
  });

  it("shows the upload page for an open link, in Portuguese when asked", async () => {
    const { token } = links.issue();
    const res = await fetch(linkUrl(token), { headers: { "accept-language": "pt-BR,pt;q=0.9" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const html = await res.text();
    expect(html).toContain('<input type="file" id="file">');
    expect(html).toContain("Enviar um arquivo");
    expect(links.stateOf(token)).toEqual({ state: "open" });
  });

  it("says a used or unknown link takes nothing more", async () => {
    const { token } = links.issue();
    await fetch(linkUrl(token), { method: "POST", body: PNG });
    expect(await (await fetch(linkUrl(token))).text()).toContain("already uploaded");
    expect(await (await fetch(linkUrl("y".repeat(43)))).text()).toContain("has expired");
  });

  it("answers 405 to other methods on a link", async () => {
    const { token } = links.issue();
    const res = await fetch(linkUrl(token), { method: "PUT", body: PNG });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, POST");
    expect(links.stateOf(token)).toEqual({ state: "open" });
  });

  it("accepts a connected app's bearer key without a one-time link", async () => {
    const res = await fetch(`${base}/upload`, {
      method: "POST",
      body: PNG,
      headers: { authorization: "Bearer app-key" },
    });
    expect(res.status).toBe(200);
    expect(putUpload).toHaveBeenCalledTimes(1);
  });

  it("still asks for the key on /upload without a link", async () => {
    const res = await fetch(`${base}/upload`, { method: "POST", body: PNG });
    expect(res.status).toBe(401);
    const bad = await fetch(`${base}/upload?t=short`, { method: "POST", body: PNG });
    expect(bad.status).toBe(401);
    const keyed = await fetch(`${base}/upload`, {
      method: "POST",
      body: PNG,
      headers: { authorization: "Bearer line-key" },
    });
    expect(keyed.status).toBe(200);
  });
});
