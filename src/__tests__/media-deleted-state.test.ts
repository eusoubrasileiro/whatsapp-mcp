/** What a deleted file leaves behind on its message, and who respects it. */
import path from "node:path";
import { sql } from "drizzle-orm";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  getDb,
  getMessageById,
  initializeDatabase,
  resetDatabase,
  storeMessage,
} from "../database.ts";
import { countNotSaved, setMediaChatSave } from "../db/media-chats.ts";
import { markMediaDeleted } from "../db/media-delete.ts";
import { recordMediaSaveTry } from "../db/media-queue.ts";
import { createMediaAutosave } from "../media-autosave.ts";
import { resetStorageClient, setStorageClient } from "../storage.ts";
import { memoryStore, tempData, writes } from "./helpers/media.ts";
import { mediaMessage } from "./helpers/media-message.ts";

const { downloadMedia } = vi.hoisted(() => ({ downloadMedia: vi.fn() }));
vi.mock("../whatsapp.ts", () => ({ downloadMedia, socketState: { socket: null } }));

const CHAT = "111@lid";
const BYTES = Buffer.from("voice note");
const NOW = new Date("2026-12-27T12:00:00Z");
const logger = pino({ level: "silent" });

let data: ReturnType<typeof tempData>;
let db: string;

const receive = (id: string, chat = CHAT) => storeMessage(mediaMessage(id, chat, BYTES, NOW));
const row = (id: string, chat = CHAT) =>
  getDb().get<{
    key: string | null;
    ended: string | null;
    text: string | null;
    model: string | null;
  }>(
    sql`SELECT media_object_key AS key, media_save_ended AS ended, media_text AS text,
          media_text_model AS model
        FROM messages WHERE id = ${id} AND chat_jid = ${chat}`,
  );
const drain = () =>
  createMediaAutosave({
    download: downloadMedia,
    logger,
    maxBytes: 1000,
    isConnected: () => true,
    freeBytes: async () => Number.POSITIVE_INFINITY,
    now: () => NOW,
    backlogPauseMs: 0,
  }).drain();
/** Save a message's file and then delete it. */
async function saveAndDelete(id: string, chat = CHAT) {
  await drain();
  markMediaDeleted(id, row(id, chat)!.key!);
  downloadMedia.mockClear();
}

beforeEach(() => {
  data = tempData();
  db = path.join(data.dir, "whatsapp.db");
  initializeDatabase(db);
  downloadMedia.mockReset().mockImplementation(writes(BYTES));
  setStorageClient(memoryStore().client);
});
afterEach(() => {
  resetDatabase();
  resetStorageClient();
  data.remove();
});

describe("a deleted file is not saved again by itself", () => {
  it("after a restart", async () => {
    receive("a");
    await saveAndDelete("a");
    resetDatabase();
    initializeDatabase(db);
    await drain();
    expect(downloadMedia).not.toHaveBeenCalled();
  });

  it("after its chat is switched off and on", async () => {
    receive("a");
    await saveAndDelete("a");
    setMediaChatSave((address) => address === CHAT, false);
    setMediaChatSave((address) => address === CHAT, true);
    await drain();
    expect(downloadMedia).not.toHaveBeenCalled();
  });

  it("when the same message arrives a second time", async () => {
    receive("a");
    await saveAndDelete("a");
    receive("a");
    await drain();
    expect(downloadMedia).not.toHaveBeenCalled();
    expect(row("a")?.ended).toBe("deleted");
  });
});

describe("not_saved", () => {
  it("leaves out the deleted files, and only them", () => {
    for (const id of ["waiting", "gone", "failed", "deleted"]) receive(id);
    recordMediaSaveTry({ id: "gone", chat_jid: CHAT }, { attempts: 1, ended: "gone" });
    recordMediaSaveTry({ id: "failed", chat_jid: CHAT }, { attempts: 6, ended: "failed" });
    getDb().run(sql`UPDATE messages SET media_save_ended = 'deleted' WHERE id = 'deleted'`);

    const count = countNotSaved({
      since: new Date(0),
      maxBytes: 1000,
      largestThatFits: Number.POSITIVE_INFINITY,
    });
    expect(count).toEqual({ files: 3, gone: 1, failed: 1, too_big: 0, no_space: 0 });
  });
});
