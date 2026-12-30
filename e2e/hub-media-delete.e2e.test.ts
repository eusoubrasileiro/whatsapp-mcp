/**
 * The deletion of one chat's saved files from the hub's page: the real server, the real hub, the
 * dev RustFS (`pnpm test:e2e:deps`) and a real browser at phone width, by keyboard.
 */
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
import { type E2ePage, openPage } from "./support/browser.ts";
import { type E2eHub, startHub } from "./support/hub.ts";
import { openSession } from "./support/mcp-client.ts";
import { bucketEnv, DEV_S3_URL, devS3, dropBucket, uniqueBucket } from "./support/s3.ts";
import { type E2eServer, startServer } from "./support/server.ts";

const bucket = uniqueBucket("hub-delete-e2e");
const secret = randomBytes(32).toString("hex");
const CHOSEN = "120363000000000001@g.us";
const OTHER = "120363000000000002@g.us";

const files = [
  { id: "a", chat: CHOSEN },
  { id: "b", chat: CHOSEN },
  { id: "c", chat: CHOSEN },
  { id: "d", chat: OTHER },
].map((file) => ({ ...file, key: `t/e2e/${file.chat}/${file.id}.jpg`, bytes: randomBytes(64) }));
const status = async (key: string) => (await fetch(`${DEV_S3_URL}/${bucket}/${key}`)).status;

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "whatsapp-mcp-e2e-hub-delete-"));
let s3: Client;
let server: E2eServer;
let hub: E2eHub;
let page: E2ePage;

beforeAll(async () => {
  s3 = devS3();
  await s3.makeBucket(bucket, "us-east-1");
  initializeDatabase(path.join(dataDir, "data", "whatsapp.db"));
  for (const { id, chat, key, bytes } of files) {
    await s3.putObject(bucket, key, bytes, bytes.length);
    storeChat({ jid: chat, name: chat === CHOSEN ? "Project Falcon" : "Team lunch" });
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
    env: { ...bucketEnv(bucket), INSTANCE_LABEL: "personal", HUB_INSTANCE_SECRET: secret },
  });
  hub = await startHub({
    instances: [{ label: "personal", url: server.qrUrl }],
    env: { HUB_INSTANCE_SECRET: secret },
  });
  page = await openPage({ width: 360, height: 800 });
});

afterAll(async () => {
  await page?.close();
  await hub?.stop();
  await server?.stop();
  await dropBucket(s3, bucket);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const NAMES = `[...document.querySelectorAll(".chat-name")].map((n) => n.textContent).join()`;
/** A part of the row of the chat with this name. */
const inRow = (name: string, selector: string) =>
  `[...document.querySelectorAll(".chat")].find((c) => c.querySelector(".chat-name").textContent === ${JSON.stringify(name)}).querySelector(${JSON.stringify(selector)})`;
const focused = (element: string) => `document.activeElement === ${element}`;

async function openSection(): Promise<void> {
  await page.evaluate(`document.querySelector("details.media summary").click()`);
  await page.until(`document.querySelectorAll(".chat").length > 0`);
}

describe("deleting a chat's files on the hub's page", () => {
  it("deletes them by keyboard, breaks their links only and keeps the messages", async () => {
    for (const { key } of files) expect(await status(key)).toBe(200);
    await page.goto(hub.url);
    await page.evaluate(`document.querySelector("#pin").focus()`);
    await page.type(hub.pin);
    await page.press("Enter");
    await page.until(`!!document.querySelector("details.media")`);
    await openSection();
    expect(await page.evaluate(NAMES)).toBe("Project Falcon,Team lunch");

    const button = inRow("Project Falcon", ".chat-delete");
    await page.evaluate(`${inRow("Project Falcon", ".switch")}.focus()`);
    await page.press("Tab");
    expect(await page.evaluate(focused(button))).toBe(true);
    await page.press("Enter");
    expect(await page.evaluate(focused(inRow("Project Falcon", ".chat-cancel")))).toBe(true);
    expect(
      await page.evaluate(`${inRow("Project Falcon", ".chat-question-text")}.textContent`),
    ).toContain("Delete 3 files (192 B) of Project Falcon?");
    expect(
      await page.evaluate("document.documentElement.scrollWidth - window.innerWidth"),
    ).toBeLessThanOrEqual(0);
    // Back from "Cancel" to the confirming button.
    await page.press("ShiftTab");
    await page.press("Enter");
    await page.until(
      `${inRow("Project Falcon", ".chat-delete-note")}.textContent === "Files deleted."`,
    );
    expect(await page.evaluate(focused(inRow("Project Falcon", ".switch")))).toBe(true);

    const [a, b, c, d] = files.map((file) => file.key) as [string, string, string, string];
    for (const key of [a, b, c]) expect([403, 404]).toContain(await status(key));
    expect(await status(d)).toBe(200);
    const session = await openSession(server.mcpUrl, server.token);
    const listed = await session.callTool("list_messages", { chat_jid: CHOSEN });
    await session.close();
    for (const id of ["a", "b", "c"]) expect(listed.text).toContain(`message ${id}`);

    await page.reload();
    await openSection();
    expect(await page.evaluate(NAMES)).toBe("Team lunch");
    await page.evaluate(`document.querySelector('[data-role="media-search"]').focus()`);
    await page.type("falcon");
    expect(await page.evaluate(NAMES)).toBe("Project Falcon");
  });
});
