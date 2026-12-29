import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { ClientRequest, createServer } from "node:http";
import https from "node:https";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ensureBucketReady,
  getMediaBytes,
  type MediaStorageClient,
  publicUrlFor,
  putMedia,
  putUpload,
  resetStorageClient,
  setStorageClient,
} from "../storage.ts";
import { memoryStore } from "./helpers/media.ts";

const files = mkdtempSync(path.join(tmpdir(), "wa-storage-test-"));
const fileWith = (content: string | Buffer): string => {
  const file = path.join(files, randomUUID());
  writeFileSync(file, content);
  return file;
};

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
    statObject: vi.fn().mockResolvedValue({ size: 7 }),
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
  "S3_USE_SSL",
  "MEDIA_PUBLIC_BASE_URL",
  "TENANT_ID",
];

describe("storage", () => {
  afterAll(() => rmSync(files, { recursive: true, force: true }));
  beforeEach(() => {
    for (const k of envKeys) savedEnv[k] = process.env[k];
    process.env.S3_BUCKET = "test-bucket";
    process.env.S3_REGION = "us-east-1";
    process.env.S3_SKIP_POLICY = "false";
    process.env.MEDIA_PUBLIC_BASE_URL = "http://localhost:9000/test-bucket";
    process.env.TENANT_ID = "default";
    process.env.S3_ENDPOINT = "localhost";
    process.env.S3_PORT = "9000";
  });

  afterEach(() => {
    resetStorageClient();
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  // ── putMedia ───────────────────────────────────────────────────────

  describe("putMedia", () => {
    it("computes key as t/{tenantId}/{sanitizedJid}/{msgId}.{ext}", async () => {
      const mock = makeMockClient();
      setStorageClient(mock as unknown as MediaStorageClient);

      const { key } = await putMedia({
        chatJid: "5511900000007@s.whatsapp.net",
        messageId: "msg123",
        ext: "jpg",
        mimetype: "image/jpeg",
        path: fileWith("fake"),
      });

      expect(key).toBe("t/default/5511900000007@s.whatsapp.net/msg123.jpg");
    });

    it("sanitizes special characters in JID", async () => {
      const mock = makeMockClient();
      setStorageClient(mock as unknown as MediaStorageClient);

      const { key } = await putMedia({
        chatJid: "group+abc!@g.us",
        messageId: "msg999",
        ext: "mp4",
        mimetype: "video/mp4",
        path: fileWith("fake"),
      });

      expect(key).toBe("t/default/group_abc_@g.us/msg999.mp4");
    });

    it("calls putObject with correct bucket, key, stream, size, and content-type", async () => {
      const mock = makeMockClient();
      setStorageClient(mock as unknown as MediaStorageClient);

      await putMedia({
        chatJid: "123@s.whatsapp.net",
        messageId: "abc",
        ext: "jpg",
        mimetype: "image/jpeg",
        path: fileWith("hello"),
      });

      expect(mock.putObject).toHaveBeenCalledWith(
        "test-bucket",
        "t/default/123@s.whatsapp.net/abc.jpg",
        expect.any(Readable),
        5,
        { "Content-Type": "image/jpeg" },
      );
    });

    it("uses tenantId from params when provided", async () => {
      const mock = makeMockClient();
      setStorageClient(mock as unknown as MediaStorageClient);

      const { key } = await putMedia({
        tenantId: "acme",
        chatJid: "123@s.whatsapp.net",
        messageId: "abc",
        ext: "pdf",
        mimetype: "application/pdf",
        path: fileWith("doc"),
      });

      expect(key).toMatch(/^t\/acme\//);
    });

    it("returns url via publicUrlFor", async () => {
      const mock = makeMockClient();
      setStorageClient(mock as unknown as MediaStorageClient);

      const { url } = await putMedia({
        chatJid: "123@s.whatsapp.net",
        messageId: "abc",
        ext: "jpg",
        mimetype: "image/jpeg",
        path: fileWith("x"),
      });

      expect(url).toBe("http://localhost:9000/test-bucket/t/default/123@s.whatsapp.net/abc.jpg");
    });
  });

  describe("putMedia of a file larger than one part", () => {
    const MIB = 1024 * 1024;
    const big = randomBytes(17 * MIB);
    const put = () =>
      putMedia({
        chatJid: "1@lid",
        messageId: "big",
        ext: "bin",
        mimetype: "application/octet-stream",
        path: fileWith(big),
      });

    it("sends it in parts of 8 MiB, one at a time", async () => {
      const store = memoryStore();
      const sizes: number[] = [];
      let sending = 0;
      const client = store.client as unknown as MediaStorageClient;
      const uploadPart = client.uploadPart.bind(client);
      client.uploadPart = async (part, payload) => {
        expect(++sending).toBe(1);
        sizes.push(payload.length);
        expect(part.headers["Content-Length"]).toBe(payload.length);
        const done = await uploadPart(part, payload);
        sending--;
        return done;
      };
      setStorageClient(client);

      const { key } = await put();

      expect(sizes).toEqual([8 * MIB, 8 * MIB, MIB]);
      expect(store.objects.get(key)?.equals(big)).toBe(true);
    });

    it("sends a file of exactly one part in a single request", async () => {
      const mock = makeMockClient();
      setStorageClient(mock as unknown as MediaStorageClient);

      await putMedia({
        chatJid: "1@lid",
        messageId: "one-part",
        ext: "bin",
        mimetype: "application/octet-stream",
        path: fileWith(big.subarray(0, 8 * MIB)),
      });

      expect(mock.putObject).toHaveBeenCalledOnce();
    });

    it("sends no empty part after a file that is a whole number of parts", async () => {
      const store = memoryStore();
      const client = store.client as unknown as MediaStorageClient;
      const uploadPart = vi.spyOn(client, "uploadPart");
      setStorageClient(client);

      await putMedia({
        chatJid: "1@lid",
        messageId: "two-parts",
        ext: "bin",
        mimetype: "application/octet-stream",
        path: fileWith(big.subarray(0, 16 * MIB)),
      });

      expect(uploadPart.mock.calls.map(([, payload]) => payload.length)).toEqual([
        8 * MIB,
        8 * MIB,
      ]);
    });

    it("aborts an upload that fails halfway", async () => {
      const store = memoryStore();
      store.faults.cutAtPart = 2;
      setStorageClient(store.client);
      await expect(put()).rejects.toThrow("upload cut");
      expect([...store.objects, ...store.unfinished]).toEqual([]);
    });

    it("gives up after two hours, and aborts", async () => {
      const store = memoryStore();
      const client = store.client as unknown as MediaStorageClient;
      const stuck = vi.fn(() => new Promise<never>(() => {}));
      client.uploadPart = stuck;
      const abort = vi.spyOn(client, "abortMultipartUpload");
      setStorageClient(client);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const failed = expect(put()).rejects.toThrow("took too long");
      await vi.waitFor(() => expect(stuck).toHaveBeenCalled());
      // A minute short of the limit: `vi.waitFor` has already moved the fake clock a little.
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000 - 60_000);
      // The abort follows the timer with no disk access in between, so it is seen at once.
      expect(abort).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      await failed;
      vi.useRealTimers();
      expect([...store.unfinished]).toEqual([]);
    });

    it("reports the upload's own error when the store cannot be told to abort", async () => {
      const store = memoryStore();
      store.faults.cutAtPart = 1;
      const client = store.client as unknown as MediaStorageClient;
      client.abortMultipartUpload = async () => {
        throw new Error("gone");
      };
      setStorageClient(client);
      await expect(put()).rejects.toThrow("upload cut");
    });
  });

  it("gives up a store request that moves no byte for a minute", async () => {
    const silent = createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    process.env.S3_ENDPOINT = "127.0.0.1";
    process.env.S3_PORT = String((silent.address() as AddressInfo).port);
    const waits: number[] = [];
    const setTimeoutOfRequest = ClientRequest.prototype.setTimeout;
    const spy = vi.spyOn(ClientRequest.prototype, "setTimeout").mockImplementation(function (
      this: ClientRequest,
      ms,
      onTimeout,
    ) {
      waits.push(ms);
      return setTimeoutOfRequest.call(this, 50, onTimeout);
    });
    try {
      await expect(ensureBucketReady()).rejects.toThrow("stopped answering");
      expect(waits).toContain(60_000);
    } finally {
      spy.mockRestore();
      silent.closeAllConnections();
      silent.close();
    }
  });

  it.each([
    ["true", true],
    ["false", false],
  ])("with S3_USE_SSL=%s speaks TLS: %s", async (useSsl, tls) => {
    // The client's TLS agent encrypts either way, so the module asked is checked as well.
    const overTls = vi.spyOn(https, "request");
    let heard: number | undefined;
    const listener = createTcpServer((socket) => {
      socket.once("data", (chunk) => {
        heard = (chunk as Buffer)[0];
        socket.destroy();
      });
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    process.env.S3_USE_SSL = useSsl;
    process.env.S3_ENDPOINT = "127.0.0.1";
    process.env.S3_PORT = String((listener.address() as AddressInfo).port);
    try {
      await expect(
        putUpload({ buffer: Buffer.from("x"), mimetype: "a/b", ext: "bin" }),
      ).rejects.toThrow();
      expect(heard).toBeDefined();
      expect(heard === 0x16).toBe(tls); // 0x16 opens a TLS handshake
      expect(overTls.mock.calls.length > 0).toBe(tls);
    } finally {
      overTls.mockRestore();
      listener.close();
    }
  });

  // ── putUpload ──────────────────────────────────────────────────────

  describe("putUpload", () => {
    it("writes to t/{tenantId}/uploads/{uuid}.{ext}", async () => {
      const mock = makeMockClient();
      setStorageClient(mock as unknown as MediaStorageClient);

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
      setStorageClient(mock as unknown as MediaStorageClient);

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
      setStorageClient(mock as unknown as MediaStorageClient);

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
      setStorageClient(mock as unknown as MediaStorageClient);

      const { key, url } = await putUpload({
        buffer: Buffer.from("x"),
        mimetype: "image/png",
        ext: "png",
      });

      expect(url).toBe(`http://localhost:9000/test-bucket/${key}`);
    });
  });

  // ── publicUrlFor ───────────────────────────────────────────────────

  describe("publicUrlFor", () => {
    it("prefixes key with MEDIA_PUBLIC_BASE_URL", () => {
      process.env.MEDIA_PUBLIC_BASE_URL = "https://media.example.com";
      expect(publicUrlFor("t/default/jid/msg.jpg")).toBe(
        "https://media.example.com/t/default/jid/msg.jpg",
      );
    });

    it("strips trailing slash from base URL", () => {
      process.env.MEDIA_PUBLIC_BASE_URL = "https://media.example.com/";
      expect(publicUrlFor("t/default/jid/msg.jpg")).toBe(
        "https://media.example.com/t/default/jid/msg.jpg",
      );
    });

    it("is independent of S3_ENDPOINT", () => {
      process.env.S3_ENDPOINT = "internal.minio:9000";
      process.env.MEDIA_PUBLIC_BASE_URL = "https://media.example.com";
      expect(publicUrlFor("some/key.jpg")).toBe("https://media.example.com/some/key.jpg");
    });
  });

  // ── getBucket default (S3_BUCKET unset) ───────────────────────────

  describe("getBucket default", () => {
    it("uses 'amiticia-media' as default bucket name when S3_BUCKET is unset", async () => {
      delete process.env.S3_BUCKET;
      // Verify via publicUrlFor — it embeds the bucket in the URL default
      delete process.env.MEDIA_PUBLIC_BASE_URL;
      const url = publicUrlFor("t/default/jid/msg.jpg");
      expect(url).toBe("http://localhost:9000/amiticia-media/t/default/jid/msg.jpg");
    });

    it("uses S3_BUCKET env var over the default", async () => {
      process.env.S3_BUCKET = "custom-bucket";
      delete process.env.MEDIA_PUBLIC_BASE_URL;
      const url = publicUrlFor("t/default/jid/msg.jpg");
      expect(url).toBe("http://localhost:9000/custom-bucket/t/default/jid/msg.jpg");
    });
  });

  // ── parseBoolEnv edge cases (exercised via ensureBucketReady / getClient) ─

  describe("parseBoolEnv edge cases", () => {
    it("treats 'TRUE' (uppercase) as true (case-insensitive)", async () => {
      process.env.S3_SKIP_POLICY = "TRUE";
      const mock = makeMockClient();
      setStorageClient(mock as unknown as MediaStorageClient);

      await ensureBucketReady();

      expect(mock.setBucketPolicy).not.toHaveBeenCalled();
    });

    it("treats 'True' (mixed case) as true", async () => {
      process.env.S3_SKIP_POLICY = "True";
      const mock = makeMockClient();
      setStorageClient(mock as unknown as MediaStorageClient);

      await ensureBucketReady();

      expect(mock.setBucketPolicy).not.toHaveBeenCalled();
    });

    it("treats any value other than 'true' (case variants) as false", async () => {
      process.env.S3_SKIP_POLICY = "yes";
      const mock = makeMockClient();
      setStorageClient(mock as unknown as MediaStorageClient);

      await ensureBucketReady();

      // "yes" is not "true" — policy should be applied
      expect(mock.setBucketPolicy).toHaveBeenCalledOnce();
    });

    it("uses default false when S3_SKIP_POLICY is unset", async () => {
      delete process.env.S3_SKIP_POLICY;
      const mock = makeMockClient();
      setStorageClient(mock as unknown as MediaStorageClient);

      await ensureBucketReady();

      // defaultValue is false → policy applied
      expect(mock.setBucketPolicy).toHaveBeenCalledOnce();
    });
  });

  // ── ensureBucketReady ──────────────────────────────────────────────

  describe("ensureBucketReady", () => {
    it("creates bucket when it does not exist", async () => {
      const mock = makeMockClient({ bucketExists: vi.fn().mockResolvedValue(false) });
      setStorageClient(mock as unknown as MediaStorageClient);

      await ensureBucketReady();

      expect(mock.makeBucket).toHaveBeenCalledWith("test-bucket", "us-east-1");
    });

    it("does not create bucket when it already exists", async () => {
      const mock = makeMockClient({ bucketExists: vi.fn().mockResolvedValue(true) });
      setStorageClient(mock as unknown as MediaStorageClient);

      await ensureBucketReady();

      expect(mock.makeBucket).not.toHaveBeenCalled();
    });

    it("applies public-read policy when S3_SKIP_POLICY=false", async () => {
      process.env.S3_SKIP_POLICY = "false";
      const mock = makeMockClient();
      setStorageClient(mock as unknown as MediaStorageClient);

      await ensureBucketReady();

      expect(mock.setBucketPolicy).toHaveBeenCalledOnce();
      const policyStr = mock.setBucketPolicy.mock.calls[0][1] as string;
      const policy = JSON.parse(policyStr);
      expect(policy.Statement[0].Effect).toBe("Allow");
      expect(policy.Statement[0].Principal).toBe("*");
      expect(policy.Statement[0].Action).toBe("s3:GetObject");
      expect(policy.Statement[0].Resource).toContain("test-bucket");
    });

    it("skips policy when S3_SKIP_POLICY=true", async () => {
      process.env.S3_SKIP_POLICY = "true";
      const mock = makeMockClient();
      setStorageClient(mock as unknown as MediaStorageClient);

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
      setStorageClient(mock as unknown as MediaStorageClient);

      const out = await getMediaBytes("t/default/x/y.ogg");

      expect(getObject).toHaveBeenCalledWith("test-bucket", "t/default/x/y.ogg");
      expect(out.toString()).toBe("hello world");
    });
  });
});
