import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetMediaLinkSecret, verifyMediaLink } from "../media-link.ts";
import {
  ensureBucketReady,
  getMediaBytes,
  getMediaStream,
  type MediaStorageClient,
  publicUrlFor,
  putMedia,
  putUpload,
  resetStorageClient,
  setStorageClient,
} from "../storage.ts";

function makeMockClient(
  overrides: {
    putObject?: ReturnType<typeof vi.fn>;
    bucketExists?: ReturnType<typeof vi.fn>;
    makeBucket?: ReturnType<typeof vi.fn>;
    setBucketPolicy?: ReturnType<typeof vi.fn>;
    getObject?: ReturnType<typeof vi.fn>;
  } = {},
) {
  return {
    putObject: overrides.putObject ?? vi.fn().mockResolvedValue({}),
    bucketExists: overrides.bucketExists ?? vi.fn().mockResolvedValue(false),
    makeBucket: overrides.makeBucket ?? vi.fn().mockResolvedValue(undefined),
    setBucketPolicy: overrides.setBucketPolicy ?? vi.fn().mockResolvedValue(undefined),
    getObject:
      overrides.getObject ?? vi.fn().mockResolvedValue(Readable.from([Buffer.from("default")])),
  };
}

const savedEnv: Record<string, string | undefined> = {};
const envKeys = [
  "S3_BUCKET",
  "S3_REGION",
  "S3_SKIP_POLICY",
  "S3_ENDPOINT",
  "S3_PORT",
  "MEDIA_PUBLIC_BASE_URL",
  "TENANT_ID",
  "UPLOAD_SERVER_PORT",
  "MEDIA_LINK_SECRET",
  "MEDIA_LINK_TTL_S",
  "MCP_AUTH_TOKEN",
];

/** The link without its signature, and the signature checked against the key. */
function unsigned(url: string): string {
  const u = new URL(url);
  const key = decodeURIComponent(u.pathname).replace(/^.*?\/(t\/.*)$/, "$1");
  expect(verifyMediaLink(key, u.searchParams.get("exp"), u.searchParams.get("sig"))).toBe(true);
  return url.split("?")[0];
}

describe("storage", () => {
  beforeEach(() => {
    for (const k of envKeys) savedEnv[k] = process.env[k];
    process.env.S3_BUCKET = "test-bucket";
    process.env.S3_REGION = "us-east-1";
    process.env.S3_SKIP_POLICY = "false";
    process.env.MEDIA_PUBLIC_BASE_URL = "http://localhost:9000/test-bucket";
    process.env.TENANT_ID = "default";
    process.env.S3_ENDPOINT = "localhost";
    process.env.S3_PORT = "9000";
    process.env.MEDIA_LINK_SECRET = "x".repeat(32);
    resetMediaLinkSecret();
  });

  afterEach(() => {
    resetStorageClient();
    resetMediaLinkSecret();
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  // ── putMedia ───────────────────────────────────────────────────────

  describe("putMedia", () => {
    it("computes key as t/{tenantId}/{sanitizedJid}/{msgId}.{ext}", async () => {
      const mock = makeMockClient();
      setStorageClient(mock as MediaStorageClient);

      const { key } = await putMedia({
        chatJid: "5511900000007@s.whatsapp.net",
        messageId: "msg123",
        ext: "jpg",
        mimetype: "image/jpeg",
        buffer: Buffer.from("fake"),
      });

      expect(key).toBe("t/default/5511900000007@s.whatsapp.net/msg123.jpg");
    });

    it("sanitizes special characters in JID", async () => {
      const mock = makeMockClient();
      setStorageClient(mock as MediaStorageClient);

      const { key } = await putMedia({
        chatJid: "group+abc!@g.us",
        messageId: "msg999",
        ext: "mp4",
        mimetype: "video/mp4",
        buffer: Buffer.from("fake"),
      });

      expect(key).toBe("t/default/group_abc_@g.us/msg999.mp4");
    });

    it("calls putObject with correct bucket, key, buffer, size, and content-type", async () => {
      const mock = makeMockClient();
      setStorageClient(mock as MediaStorageClient);

      const buffer = Buffer.from("hello");
      await putMedia({
        chatJid: "123@s.whatsapp.net",
        messageId: "abc",
        ext: "jpg",
        mimetype: "image/jpeg",
        buffer,
      });

      expect(mock.putObject).toHaveBeenCalledWith(
        "test-bucket",
        "t/default/123@s.whatsapp.net/abc.jpg",
        buffer,
        5,
        { "Content-Type": "image/jpeg" },
      );
    });

    it("uses tenantId from params when provided", async () => {
      const mock = makeMockClient();
      setStorageClient(mock as MediaStorageClient);

      const { key } = await putMedia({
        tenantId: "acme",
        chatJid: "123@s.whatsapp.net",
        messageId: "abc",
        ext: "pdf",
        mimetype: "application/pdf",
        buffer: Buffer.from("doc"),
      });

      expect(key).toMatch(/^t\/acme\//);
    });

    it("returns url via publicUrlFor", async () => {
      const mock = makeMockClient();
      setStorageClient(mock as MediaStorageClient);

      const { url } = await putMedia({
        chatJid: "123@s.whatsapp.net",
        messageId: "abc",
        ext: "jpg",
        mimetype: "image/jpeg",
        buffer: Buffer.from("x"),
      });

      expect(unsigned(url)).toBe(
        "http://localhost:9000/test-bucket/t/default/123@s.whatsapp.net/abc.jpg",
      );
    });
  });

  // ── putUpload ──────────────────────────────────────────────────────

  describe("putUpload", () => {
    it("writes to t/{tenantId}/uploads/{uuid}.{ext}", async () => {
      const mock = makeMockClient();
      setStorageClient(mock as MediaStorageClient);

      const { key } = await putUpload({
        buffer: Buffer.from("fake"),
        mimetype: "video/mp4",
        ext: "mp4",
      });

      expect(key).toMatch(
        /^t\/default\/uploads\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.mp4$/,
      );
    });

    it("calls putObject with bucket, key, buffer, size, content-type", async () => {
      const mock = makeMockClient();
      setStorageClient(mock as MediaStorageClient);

      const buffer = Buffer.from("payload-bytes");
      const { key } = await putUpload({
        buffer,
        mimetype: "image/jpeg",
        ext: "jpg",
      });

      expect(mock.putObject).toHaveBeenCalledWith("test-bucket", key, buffer, buffer.length, {
        "Content-Type": "image/jpeg",
      });
    });

    it("uses provided tenantId override", async () => {
      const mock = makeMockClient();
      setStorageClient(mock as MediaStorageClient);

      const { key } = await putUpload({
        tenantId: "acme",
        buffer: Buffer.from("x"),
        mimetype: "application/pdf",
        ext: "pdf",
      });

      expect(key).toMatch(/^t\/acme\/uploads\//);
    });

    it("returns url via publicUrlFor", async () => {
      const mock = makeMockClient();
      setStorageClient(mock as MediaStorageClient);

      const { key, url } = await putUpload({
        buffer: Buffer.from("x"),
        mimetype: "image/png",
        ext: "png",
      });

      expect(unsigned(url)).toBe(`http://localhost:9000/test-bucket/${key}`);
    });
  });

  // ── publicUrlFor ───────────────────────────────────────────────────

  describe("publicUrlFor", () => {
    it("prefixes key with MEDIA_PUBLIC_BASE_URL", () => {
      process.env.MEDIA_PUBLIC_BASE_URL = "https://media.example.com";
      expect(unsigned(publicUrlFor("t/default/jid/msg.jpg"))).toBe(
        "https://media.example.com/t/default/jid/msg.jpg",
      );
    });

    it("strips trailing slash from base URL", () => {
      process.env.MEDIA_PUBLIC_BASE_URL = "https://media.example.com/";
      expect(unsigned(publicUrlFor("t/default/jid/msg.jpg"))).toBe(
        "https://media.example.com/t/default/jid/msg.jpg",
      );
    });

    it("is independent of S3_ENDPOINT", () => {
      process.env.S3_ENDPOINT = "internal.minio:9000";
      process.env.MEDIA_PUBLIC_BASE_URL = "https://media.example.com";
      expect(unsigned(publicUrlFor("t/default/key.jpg"))).toBe(
        "https://media.example.com/t/default/key.jpg",
      );
    });

    it("signs a link that expires after MEDIA_LINK_TTL_S", () => {
      process.env.MEDIA_LINK_TTL_S = "60";
      const now = Date.UTC(2026, 11, 14, 12, 0, 0);
      const u = new URL(publicUrlFor("t/default/jid/msg.jpg", now));
      const exp = u.searchParams.get("exp");
      const sig = u.searchParams.get("sig");

      expect(Number(exp)).toBe(now / 1000 + 60);
      expect(verifyMediaLink("t/default/jid/msg.jpg", exp, sig, { nowMs: now + 59_000 })).toBe(
        true,
      );
      expect(verifyMediaLink("t/default/jid/msg.jpg", exp, sig, { nowMs: now + 60_000 })).toBe(
        false,
      );
      expect(verifyMediaLink("t/default/jid/other.jpg", exp, sig, { nowMs: now })).toBe(false);
    });
  });

  // ── getBucket default (S3_BUCKET unset) ───────────────────────────

  describe("getBucket default", () => {
    it("uses 'amiticia-media' as default bucket name when S3_BUCKET is unset", async () => {
      delete process.env.S3_BUCKET;
      const mock = makeMockClient();
      setStorageClient(mock as MediaStorageClient);

      await ensureBucketReady();

      expect(mock.bucketExists).toHaveBeenCalledWith("amiticia-media");
    });

    it("uses S3_BUCKET env var over the default", async () => {
      process.env.S3_BUCKET = "custom-bucket";
      const mock = makeMockClient();
      setStorageClient(mock as MediaStorageClient);

      await ensureBucketReady();

      expect(mock.bucketExists).toHaveBeenCalledWith("custom-bucket");
    });
  });

  // ── default media base: this server's own signed route, never the store ──

  describe("media base default", () => {
    it("points at the upload listener's /media route when MEDIA_PUBLIC_BASE_URL is unset", () => {
      delete process.env.MEDIA_PUBLIC_BASE_URL;
      delete process.env.UPLOAD_SERVER_PORT;
      expect(unsigned(publicUrlFor("t/default/jid/msg.jpg"))).toBe(
        "http://localhost:39003/media/t/default/jid/msg.jpg",
      );
    });
  });

  // ── parseBoolEnv edge cases (exercised via ensureBucketReady / getClient) ─

  describe("parseBoolEnv edge cases", () => {
    it("treats 'TRUE' (uppercase) as true (case-insensitive)", async () => {
      process.env.S3_SKIP_POLICY = "TRUE";
      const mock = makeMockClient();
      setStorageClient(mock as MediaStorageClient);

      await ensureBucketReady();

      expect(mock.setBucketPolicy).not.toHaveBeenCalled();
    });

    it("treats 'True' (mixed case) as true", async () => {
      process.env.S3_SKIP_POLICY = "True";
      const mock = makeMockClient();
      setStorageClient(mock as MediaStorageClient);

      await ensureBucketReady();

      expect(mock.setBucketPolicy).not.toHaveBeenCalled();
    });

    it("treats any value other than 'true' (case variants) as false", async () => {
      process.env.S3_SKIP_POLICY = "yes";
      const mock = makeMockClient();
      setStorageClient(mock as MediaStorageClient);

      await ensureBucketReady();

      // "yes" is not "true" — policy should be applied
      expect(mock.setBucketPolicy).toHaveBeenCalledOnce();
    });

    it("uses default false when S3_SKIP_POLICY is unset", async () => {
      delete process.env.S3_SKIP_POLICY;
      const mock = makeMockClient();
      setStorageClient(mock as MediaStorageClient);

      await ensureBucketReady();

      // defaultValue is false → policy applied
      expect(mock.setBucketPolicy).toHaveBeenCalledOnce();
    });
  });

  // ── ensureBucketReady ──────────────────────────────────────────────

  describe("ensureBucketReady", () => {
    it("creates bucket when it does not exist", async () => {
      const mock = makeMockClient({ bucketExists: vi.fn().mockResolvedValue(false) });
      setStorageClient(mock as MediaStorageClient);

      await ensureBucketReady();

      expect(mock.makeBucket).toHaveBeenCalledWith("test-bucket", "us-east-1");
    });

    it("does not create bucket when it already exists", async () => {
      const mock = makeMockClient({ bucketExists: vi.fn().mockResolvedValue(true) });
      setStorageClient(mock as MediaStorageClient);

      await ensureBucketReady();

      expect(mock.makeBucket).not.toHaveBeenCalled();
    });

    it("drops any bucket policy, so no object is readable by its key alone", async () => {
      process.env.S3_SKIP_POLICY = "false";
      const mock = makeMockClient();
      setStorageClient(mock as MediaStorageClient);

      const result = await ensureBucketReady();

      expect(mock.setBucketPolicy).toHaveBeenCalledExactlyOnceWith("test-bucket", "");
      expect(result).toEqual({ privatePolicy: true });
    });

    it("never sets a public-read policy", async () => {
      const mock = makeMockClient();
      setStorageClient(mock as MediaStorageClient);

      await ensureBucketReady();

      for (const [, policy] of mock.setBucketPolicy.mock.calls) {
        expect(String(policy)).not.toContain("Principal");
      }
    });

    it("treats a store with no policy to drop as private", async () => {
      const err = Object.assign(new Error("no policy"), { code: "NoSuchBucketPolicy" });
      const mock = makeMockClient({ setBucketPolicy: vi.fn().mockRejectedValue(err) });
      setStorageClient(mock as MediaStorageClient);

      await expect(ensureBucketReady()).resolves.toEqual({ privatePolicy: true });
    });

    it("reports, without throwing, a store that refuses to drop its policy", async () => {
      const mock = makeMockClient({
        setBucketPolicy: vi.fn().mockRejectedValue(new Error("NotImplemented")),
      });
      setStorageClient(mock as MediaStorageClient);

      await expect(ensureBucketReady()).resolves.toEqual({ privatePolicy: false });
    });

    it("skips policy when S3_SKIP_POLICY=true", async () => {
      process.env.S3_SKIP_POLICY = "true";
      const mock = makeMockClient();
      setStorageClient(mock as MediaStorageClient);

      await ensureBucketReady();

      expect(mock.setBucketPolicy).not.toHaveBeenCalled();
    });
  });

  // ── getMediaBytes ───────────────────────────────────────────────────

  describe("getMediaBytes", () => {
    it("concatenates the stream returned by getObject into a single Buffer", async () => {
      const getObject = vi
        .fn()
        .mockResolvedValue(Readable.from([Buffer.from("hello "), Buffer.from("world")]));
      const mock = makeMockClient({ getObject });
      setStorageClient(mock as MediaStorageClient);

      const out = await getMediaBytes("t/default/x/y.ogg");

      expect(getObject).toHaveBeenCalledWith("test-bucket", "t/default/x/y.ogg");
      expect(out.toString()).toBe("hello world");
    });
  });

  // ── getMediaStream ──────────────────────────────────────────────────

  describe("getMediaStream", () => {
    it("returns the object's stream", async () => {
      const body = Readable.from([Buffer.from("bytes")]);
      const mock = makeMockClient({ getObject: vi.fn().mockResolvedValue(body) });
      setStorageClient(mock as MediaStorageClient);

      await expect(getMediaStream("t/default/x/y.ogg")).resolves.toBe(body);
    });

    it("returns null for a key the store does not have", async () => {
      const err = Object.assign(new Error("missing"), { code: "NoSuchKey" });
      const mock = makeMockClient({ getObject: vi.fn().mockRejectedValue(err) });
      setStorageClient(mock as MediaStorageClient);

      await expect(getMediaStream("t/default/x/none.ogg")).resolves.toBeNull();
    });

    it("rethrows any other store error", async () => {
      const mock = makeMockClient({ getObject: vi.fn().mockRejectedValue(new Error("down")) });
      setStorageClient(mock as MediaStorageClient);

      await expect(getMediaStream("t/default/x/y.ogg")).rejects.toThrow("down");
    });
  });

  // ── credentials: no fallback to the store's well-known default pair ──

  describe("store credentials", () => {
    it("refuses to build a client without S3_ACCESS_KEY / S3_SECRET_KEY", async () => {
      const saved = [process.env.S3_ACCESS_KEY, process.env.S3_SECRET_KEY];
      delete process.env.S3_ACCESS_KEY;
      delete process.env.S3_SECRET_KEY;
      try {
        await expect(ensureBucketReady()).rejects.toThrow(/S3_ACCESS_KEY and S3_SECRET_KEY/);
      } finally {
        if (saved[0] !== undefined) process.env.S3_ACCESS_KEY = saved[0];
        if (saved[1] !== undefined) process.env.S3_SECRET_KEY = saved[1];
      }
    });
  });
});
