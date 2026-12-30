import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";
import * as Minio from "minio";
import { assertTextSize } from "./media-size.ts";

const PART_BYTES = 8 * 1024 * 1024;
/** A store request that moves no byte for this long is given up. */
const STALL_MS = 60_000;
/** Time limit for the upload of one file. */
const UPLOAD_TIMEOUT_MS = 2 * 60 * 60_000;

export interface MediaStorageClient {
  putObject(
    bucket: string,
    key: string,
    data: Buffer | Readable,
    size?: number,
    metadata?: Record<string, string>,
  ): Promise<unknown>;
  initiateNewMultipartUpload(
    bucket: string,
    key: string,
    headers: Record<string, string>,
  ): Promise<string>;
  uploadPart(
    part: {
      bucketName: string;
      objectName: string;
      uploadID: string;
      partNumber: number;
      headers: Record<string, string | number>;
    },
    payload: Buffer,
  ): Promise<{ etag: string; part: number }>;
  completeMultipartUpload(
    bucket: string,
    key: string,
    uploadId: string,
    parts: { part: number; etag: string }[],
  ): Promise<unknown>;
  abortMultipartUpload(bucket: string, key: string, uploadId: string): Promise<void>;
  removeObject(bucket: string, key: string): Promise<void>;
  bucketExists(bucket: string): Promise<boolean>;
  makeBucket(bucket: string, region?: string): Promise<void>;
  setBucketPolicy(bucket: string, policy: string): Promise<void>;
  getObject(bucket: string, key: string): Promise<NodeJS.ReadableStream>;
  statObject(bucket: string, key: string): Promise<{ size: number }>;
}

/** Returns true when the env var is set to the string "true" (case-insensitive). */
function parseBoolEnv(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined) return defaultValue;
  return value.toLowerCase() === "true";
}

let _client: MediaStorageClient | null = null;

export function setStorageClient(client: MediaStorageClient): void {
  _client = client;
}

export function resetStorageClient(): void {
  _client = null;
}

function getBucket(): string {
  return process.env.S3_BUCKET ?? "amiticia-media";
}

function getClient(): MediaStorageClient {
  if (_client) return _client;
  const useSSL = parseBoolEnv(process.env.S3_USE_SSL, false);
  const transport = useSSL ? https : http;
  _client = new Minio.Client({
    transport: {
      request: ((...args: Parameters<typeof http.request>) => {
        const request = transport.request(...args);
        return request.setTimeout(STALL_MS, () =>
          request.destroy(new Error("The media store stopped answering")),
        );
      }) as typeof http.request,
    },
    endPoint: process.env.S3_ENDPOINT ?? "localhost",
    port: Number(process.env.S3_PORT ?? 9000),
    useSSL,
    accessKey: process.env.S3_ACCESS_KEY ?? "minioadmin",
    secretKey: process.env.S3_SECRET_KEY ?? "minioadmin",
  });
  return _client;
}

/** The last upload or removal of each key that has not ended. */
const turns = new Map<string, Promise<void>>();

/** Run `work` when every earlier upload or removal of `key` has ended. Other keys do not wait. */
function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
  const run = (turns.get(key) ?? Promise.resolve()).then(work);
  const ended = run.then(
    () => {},
    () => {},
  );
  turns.set(key, ended);
  void ended.then(() => {
    if (turns.get(key) === ended) turns.delete(key);
  });
  return run;
}

/**
 * Remove one object; one that is not there counts as removed. `onRemoved` clears what points at
 * it, before the key's next upload or removal starts.
 */
export function removeMedia(key: string, onRemoved: () => void): Promise<void> {
  return inTurn(key, async () => {
    try {
      await getClient().removeObject(getBucket(), key);
    } catch (err) {
      const { code } = err as { code?: string };
      if (code !== "NoSuchKey" && code !== "NotFound") throw err;
    }
    onRemoved();
  });
}

export function publicUrlFor(key: string): string {
  const bucket = getBucket();
  const base = (process.env.MEDIA_PUBLIC_BASE_URL ?? `http://localhost:9000/${bucket}`).replace(
    /\/$/,
    "",
  );
  return `${base}/${key}`;
}

export async function putMedia(params: {
  tenantId?: string;
  chatJid: string;
  messageId: string;
  ext: string;
  mimetype: string;
  /** The file to store. It is read in pieces, never whole. */
  path: string;
  /** Records the key, before a removal of it that is waiting starts. */
  onStored?: (key: string) => void;
}): Promise<{ key: string; url: string }> {
  const { chatJid, messageId, ext, mimetype, path } = params;
  const tenantId = params.tenantId ?? process.env.TENANT_ID ?? "default";
  const bucket = getBucket();
  const sanitizedJid = chatJid.replace(/[^a-zA-Z0-9@._-]/g, "_");
  const key = `t/${tenantId}/${sanitizedJid}/${messageId}.${ext}`;

  await inTurn(key, async () => {
    const file = await open(path, "r");
    try {
      await putFile(bucket, key, file, path, { "Content-Type": mimetype });
    } finally {
      await file.close();
    }
    params.onStored?.(key);
  });

  return { key, url: publicUrlFor(key) };
}

/**
 * One request for a file of one part, else a multipart upload, one part at a time. A multipart
 * upload that fails is aborted, so it leaves neither an object nor parts. (The client's own
 * stream upload does not abort.)
 */
async function putFile(
  bucket: string,
  key: string,
  file: FileHandle,
  path: string,
  metadata: Record<string, string>,
): Promise<void> {
  const client = getClient();
  const { size } = await file.stat();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLong = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("The upload took too long")), UPLOAD_TIMEOUT_MS);
  });
  const inTime = <T>(work: Promise<T>): Promise<T> => Promise.race([work, tooLong]);

  try {
    if (size <= PART_BYTES) {
      const body = createReadStream(path);
      try {
        await inTime(client.putObject(bucket, key, body, size, metadata));
      } finally {
        body.destroy();
      }
      return;
    }
    const uploadID = await inTime(client.initiateNewMultipartUpload(bucket, key, metadata));
    try {
      const buffer = Buffer.alloc(PART_BYTES);
      const parts: { part: number; etag: string }[] = [];
      for (let offset = 0; offset < size; offset += PART_BYTES) {
        const length = Math.min(PART_BYTES, size - offset);
        const { bytesRead } = await file.read(buffer, 0, length, offset);
        if (bytesRead !== length) throw new Error("The file changed while it was being stored");
        const { etag, part } = await inTime(
          client.uploadPart(
            {
              bucketName: bucket,
              objectName: key,
              uploadID,
              partNumber: parts.length + 1,
              headers: { "Content-Length": length },
            },
            buffer.subarray(0, length),
          ),
        );
        parts.push({ part, etag });
      }
      await inTime(client.completeMultipartUpload(bucket, key, uploadID, parts));
    } catch (err) {
      // A store that is gone cannot be told; the upload's own error is the one to report.
      await client.abortMultipartUpload(bucket, key, uploadID).catch(() => {});
      throw err;
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stores agent-supplied bytes under `t/{tenantId}/uploads/{uuid}.{ext}` so they
 * can be referenced by `send_file` as a public URL. Used by the upload HTTP
 * endpoint to bridge the host-disk → remote-MCP gap: the MCP container can't
 * read the agent's filesystem, and base64 data URLs blow up the context window
 * for any non-tiny file.
 */
export async function putUpload(params: {
  tenantId?: string;
  buffer: Buffer;
  mimetype: string;
  ext: string;
}): Promise<{ key: string; url: string }> {
  const { buffer, mimetype, ext } = params;
  const tenantId = params.tenantId ?? process.env.TENANT_ID ?? "default";
  const bucket = getBucket();
  const key = `t/${tenantId}/uploads/${randomUUID()}.${ext}`;

  await getClient().putObject(bucket, key, buffer, buffer.length, { "Content-Type": mimetype });

  return { key, url: publicUrlFor(key) };
}

/**
 * Fetch raw bytes for an existing media object. Used by transcribe/describe
 * paths that need to feed the bytes to an external API; we already uploaded
 * the file when first downloading from WhatsApp. A file too large for that is refused
 * before it is read.
 */
export async function getMediaBytes(key: string): Promise<Buffer> {
  const bucket = getBucket();
  assertTextSize((await getClient().statObject(bucket, key)).size);
  const stream = await getClient().getObject(bucket, key);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

export async function ensureBucketReady(): Promise<void> {
  const client = getClient();
  const bucket = getBucket();
  const region = process.env.S3_REGION ?? "us-east-1";
  const skipPolicy = parseBoolEnv(process.env.S3_SKIP_POLICY, false);

  const exists = await client.bucketExists(bucket);
  if (!exists) {
    await client.makeBucket(bucket, region);
  }

  if (!skipPolicy) {
    const policy = JSON.stringify({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: "*",
          Action: "s3:GetObject",
          Resource: `arn:aws:s3:::${bucket}/*`,
        },
      ],
    });
    await client.setBucketPolicy(bucket, policy);
  }
}
