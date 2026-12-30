import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Client } from "minio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closeDatabase,
  initializeDatabase,
  storeChat,
  storeMessage,
  updateMessageMediaObjectKey,
} from "../src/database.ts";
import { openSession } from "./support/mcp-client.ts";
import { bucketEnv, DEV_S3_URL, devS3, dropBucket, uniqueBucket } from "./support/s3.ts";
import { type E2eServer, startServer } from "./support/server.ts";

/**
 * The deletion of one chat's saved files against the real dev RustFS (`pnpm test:e2e:deps`): the
 * links of the deleted files stop working, another chat's link keeps working, and the messages
 * stay.
 */

const bucket = uniqueBucket("delete-e2e");
const secret = randomBytes(32).toString("hex");
const CHOSEN = "120363000000000001@g.us";
const OTHER = "120363000000000002@g.us";
const linkOf = (key: string) => `${DEV_S3_URL}/${bucket}/${key}`;
const status = async (key: string) => (await fetch(linkOf(key))).status;

const files = [
  { id: "a", chat: CHOSEN },
  { id: "b", chat: CHOSEN },
  { id: "c", chat: OTHER },
].map((file) => ({ ...file, key: `t/e2e/${file.chat}/${file.id}.jpg`, bytes: randomBytes(64) }));

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "whatsapp-mcp-e2e-delete-"));
let s3: Client;
let server: E2eServer | undefined;

beforeAll(async () => {
  s3 = devS3();
  await s3.makeBucket(bucket, "us-east-1");
  initializeDatabase(path.join(dataDir, "data", "whatsapp.db"));
  for (const { id, chat, key, bytes } of files) {
    await s3.putObject(bucket, key, bytes, bytes.length);
    storeChat({ jid: chat, name: chat === CHOSEN ? "Chosen" : "Other" });
    storeMessage({
      id,
      chat_jid: chat,
      sender: chat,
      content: `message ${id}`,
      timestamp: new Date(),
      is_from_me: false,
      media_type: "image",
      file_length: bytes.length,
    } as never);
    updateMessageMediaObjectKey(id, chat, key);
  }
  closeDatabase();
  server = await startServer({
    s3: true,
    dataDir,
    env: { ...bucketEnv(bucket), HUB_INSTANCE_SECRET: secret },
  });
});

afterAll(async () => {
  await server?.stop();
  await dropBucket(s3, bucket);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const hub = async (route: string, body?: unknown) => {
  const res = await fetch(`${server?.qrUrl}${route}`, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${secret}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() };
};

describe("deleting one chat's saved files", () => {
  it("breaks its links, leaves the other chat's, and keeps the messages", async () => {
    for (const { key } of files) expect(await status(key)).toBe(200);
    const { body } = await hub("/internal/media");
    const chat = body.chats.find((c: { name: string }) => c.name === "Chosen");

    const answer = await hub("/internal/media/chat/delete", {
      id: chat.id,
      files: chat.files,
      bytes: chat.bytes,
    });

    expect(answer).toEqual({ status: 200, body: { id: chat.id, deleted: 2, files: 0, bytes: 0 } });
    const [a, b, c] = files.map((file) => file.key);
    expect([403, 404]).toContain(await status(a as string));
    expect([403, 404]).toContain(await status(b as string));
    expect(await status(c as string)).toBe(200);

    const session = await openSession(server?.mcpUrl as string, server?.token as string);
    const listed = await session.callTool("list_messages", { chat_jid: CHOSEN });
    await session.close();
    expect(listed.text).toContain("message a");
    expect(listed.text).toContain("message b");
  });
});
