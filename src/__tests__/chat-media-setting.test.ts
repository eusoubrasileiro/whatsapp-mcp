/** Choosing per chat whether its media is saved: the setting and what the autosaver does with it. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { executeDownloadMedia } from "../actions.ts";
import {
  getDb,
  getMessageById,
  initializeDatabase,
  recordJidMapping,
  resetDatabase,
  storeMessage,
} from "../database.ts";
import { listMediaChats, setMediaChatSave } from "../db/media-chats.ts";
import { jidAliases } from "../db/schema.ts";
import { createMediaAutosave } from "../media-autosave.ts";
import { resetStorageClient, setStorageClient } from "../storage.ts";
import { tempData, writes } from "./helpers/media.ts";
import { mediaMessage } from "./helpers/media-message.ts";

const PN = "5531988887777@s.whatsapp.net";
const LID = "222333@lid";
const GROUP = "120363000000000001@g.us";
const BYTES = Buffer.from("a voice note");
const NOW = new Date("2026-12-27T12:00:00Z");

const { downloadMedia } = vi.hoisted(() => ({ downloadMedia: vi.fn() }));
vi.mock("../whatsapp.ts", () => ({ downloadMedia, socketState: { socket: null } }));
const logger = pino({ level: "silent" });
let data: ReturnType<typeof tempData>;

function receive(id: string, chat: string, over: Record<string, unknown> = {}) {
  storeMessage(mediaMessage(id, chat, BYTES, NOW, over));
}
const savedKey = (id: string, chat: string) => getMessageById(id, chat)?.media_object_key ?? null;
const asked = () => downloadMedia.mock.calls.map(([p]) => p.messageId).sort();
const turn = (address: string, save: boolean) => setMediaChatSave((a) => a === address, save);
const offChats = () => listMediaChats().chats.filter((c) => c.off);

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

beforeEach(() => {
  initializeDatabase(":memory:");
  downloadMedia.mockReset();
  downloadMedia.mockImplementation(writes(BYTES, "jpg"));
  data = tempData();
  setStorageClient({ putObject: async () => {} } as never);
});
afterEach(() => {
  resetDatabase();
  resetStorageClient();
  data.remove();
});

describe("the save-media setting of a chat", () => {
  it("is on by default, for people and groups", async () => {
    receive("person", LID);
    receive("group", GROUP);

    await drain();

    expect(asked()).toEqual(["group", "person"]);
    expect(offChats()).toEqual([]);
  });

  it("off skips new files and the backlog of that chat only, and writes nothing on them", async () => {
    receive("backlog", GROUP, { timestamp: new Date(NOW.getTime() - 3 * 86_400_000) });
    expect(turn(GROUP, false)).toBe(true);
    receive("new", GROUP);
    receive("other", LID);

    await drain();

    expect(asked()).toEqual(["other"]);
    expect(getMessageById("new", GROUP)?.content).toBe("[Audio]");
    expect(savedKey("new", GROUP)).toBeNull();
  });

  it("on again picks up the skipped files", async () => {
    receive("first", GROUP);
    turn(GROUP, false);
    await drain();
    expect(asked()).toEqual([]);

    turn(GROUP, true);
    await drain();

    expect(savedKey("first", GROUP)).not.toBeNull();
  });

  it("never removes a file already saved", async () => {
    receive("kept", GROUP);
    await drain();
    turn(GROUP, false);

    expect(savedKey("kept", GROUP)).not.toBeNull();
  });

  it("holds after two addresses are merged", async () => {
    receive("before", PN);
    turn(PN, false);
    recordJidMapping(PN, LID);
    receive("after-pn", PN);
    receive("after-lid", LID);

    await drain();

    expect(asked()).toEqual([]);
    expect(offChats().map((c) => c.address)).toEqual([LID]);
  });

  it("holds for a message kept under either address of a group of aliases", async () => {
    receive("under-pn", PN);
    receive("under-lid", LID);
    // The alias is known but the two chats were not merged.
    recordAliasOnly(PN, LID);
    turn(LID, false);

    await drain();

    expect(asked()).toEqual([]);
    expect(offChats()).toHaveLength(1);
  });

  it("lets off win when two merged addresses disagree, and on clears both", async () => {
    receive("a", PN);
    receive("b", LID);
    turn(PN, false);
    recordJidMapping(PN, LID);

    await drain();
    expect(asked()).toEqual([]);

    turn(LID, true);
    await drain();
    expect(asked()).toEqual(["a", "b"]);
  });

  it("answers false for a chat nobody has, and switching to the value it has changes nothing", () => {
    receive("a", GROUP);
    expect(turn("999@g.us", false)).toBe(false);
    expect(turn(GROUP, true)).toBe(true);
    expect(turn(GROUP, false)).toBe(true);
    expect(turn(GROUP, false)).toBe(true);
    expect(offChats()).toHaveLength(1);
  });

  it("does not stop download_media on a chat that is off", async () => {
    receive("asked", GROUP);
    turn(GROUP, false);

    await executeDownloadMedia(logger, { message_id: "asked", chat_jid: GROUP, transcribe: false });

    expect(asked()).toEqual(["asked"]);
    expect(savedKey("asked", GROUP)).not.toBeNull();
  });
});

/** An alias pair without the merge of the two chats that usually follows it. */
function recordAliasOnly(pn: string, lid: string): void {
  for (const jid of [pn, lid]) {
    getDb().insert(jidAliases).values({ jid, canonicalJid: lid }).run();
  }
}

describe("the setting on disk", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-off-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("survives reopening the database", async () => {
    const file = path.join(dir, "whatsapp.db");
    initializeDatabase(file);
    receive("a", GROUP);
    turn(GROUP, false);
    resetDatabase();

    initializeDatabase(file);
    await drain();

    expect(asked()).toEqual([]);
    expect(offChats()).toHaveLength(1);
  });

  it("is added to a database that did not have it, every chat on", async () => {
    const file = path.join(dir, "whatsapp.db");
    initializeDatabase(file);
    receive("a", GROUP);
    resetDatabase();
    const old = new Database(file);
    old.exec("DROP TABLE media_off_chats; DROP INDEX idx_messages_chat_media;");
    old.close();

    initializeDatabase(file);
    await drain();

    expect(asked()).toEqual(["a"]);
  });
});
