import { randomUUID } from "node:crypto";
import * as Minio from "minio";
import { signMediaKey } from "./media-link.ts";

export interface MediaStorageClient {
  putObject(
    bucket: string,
    key: string,
    data: Buffer,
    size?: number,
    metadata?: Record<string, string>,
  ): Promise<unknown>;
  bucketExists(bucket: string): Promise<boolean>;
  makeBucket(bucket: string, region?: string): Promise<void>;
  setBucketPolicy(bucket: string, policy: string): Promise<void>;
  getObject(bucket: string, key: string): Promise<NodeJS.ReadableStream>;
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

/** Credentials are required: there is no fallback to a store's well-known default pair. */
function readStoreCredentials(env: NodeJS.ProcessEnv = process.env): {
  accessKey: string;
  secretKey: string;
} {
  const accessKey = env.S3_ACCESS_KEY?.trim();
  const secretKey = env.S3_SECRET_KEY?.trim();
  if (!accessKey || !secretKey) {
    throw new Error(
      "S3_ACCESS_KEY and S3_SECRET_KEY must be set when S3_ENABLED=true (the store's own pair).",
    );
  }
  return { accessKey, secretKey };
}

function getClient(): MediaStorageClient {
  if (_client) return _client;
  _client = new Minio.Client({
    endPoint: process.env.S3_ENDPOINT ?? "localhost",
    port: Number(process.env.S3_PORT ?? 9000),
    useSSL: parseBoolEnv(process.env.S3_USE_SSL, false),
    ...readStoreCredentials(),
  });
  return _client;
}

/**
 * Where links to stored media start: `MEDIA_PUBLIC_BASE_URL`, else this server's own upload
 * listener (`/media`), which serves an object only for a signed, unexpired link.
 */
export function mediaBaseUrl(): string {
  const port = process.env.UPLOAD_SERVER_PORT ?? "39003";
  return (process.env.MEDIA_PUBLIC_BASE_URL ?? `http://localhost:${port}/media`).replace(/\/$/, "");
}

/** A link to one object that works until it expires (`MEDIA_LINK_TTL_S`, default one hour). */
export function publicUrlFor(key: string, nowMs: number = Date.now()): string {
  const { exp, sig } = signMediaKey(key, { nowMs });
  return `${mediaBaseUrl()}/${key}?exp=${exp}&sig=${sig}`;
}

export async function putMedia(params: {
  tenantId?: string;
  chatJid: string;
  messageId: string;
  ext: string;
  mimetype: string;
  buffer: Buffer;
}): Promise<{ key: string; url: string }> {
  const { chatJid, messageId, ext, mimetype, buffer } = params;
  const tenantId = params.tenantId ?? process.env.TENANT_ID ?? "default";
  const bucket = getBucket();
  const sanitizedJid = chatJid.replace(/[^a-zA-Z0-9@._-]/g, "_");
  const key = `t/${tenantId}/${sanitizedJid}/${messageId}.${ext}`;

  await getClient().putObject(bucket, key, buffer, buffer.length, { "Content-Type": mimetype });

  return { key, url: publicUrlFor(key) };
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
 * the file when first downloading from WhatsApp.
 */
export async function getMediaBytes(key: string): Promise<Buffer> {
  const bucket = getBucket();
  const stream = await getClient().getObject(bucket, key);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Stream one object, for the signed `/media` route. Resolves `null` when the key does not exist.
 * The caller has already checked the link's signature.
 */
export async function getMediaStream(key: string): Promise<NodeJS.ReadableStream | null> {
  try {
    return await getClient().getObject(getBucket(), key);
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "NoSuchKey" || code === "NotFound") return null;
    throw err;
  }
}

/**
 * Creates the bucket when missing and makes sure it is private. Versions before signed links set
 * a public-read policy at every start; an empty policy deletes it, so a store that was public
 * becomes private at the first start of this version. `S3_SKIP_POLICY=true` leaves the policy
 * untouched. Returns false when the store refused to drop the policy: the app still starts (a
 * number must not go down over it), and the caller logs the warning.
 */
export async function ensureBucketReady(): Promise<{ privatePolicy: boolean }> {
  const client = getClient();
  const bucket = getBucket();
  const region = process.env.S3_REGION ?? "us-east-1";
  const skipPolicy = parseBoolEnv(process.env.S3_SKIP_POLICY, false);

  const exists = await client.bucketExists(bucket);
  if (!exists) {
    await client.makeBucket(bucket, region);
  }

  if (skipPolicy) return { privatePolicy: true };
  try {
    await client.setBucketPolicy(bucket, "");
    return { privatePolicy: true };
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "NoSuchBucketPolicy") return { privatePolicy: true };
    return { privatePolicy: false };
  }
}
