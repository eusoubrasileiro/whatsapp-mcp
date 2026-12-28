/**
 * Status posts (`status@broadcast`) are never stored and never linked to a
 * contact (issue #77). Driven through the hooks `whatsapp.ts` hands to
 * `startConnection`, with the rows read back from a real in-memory database.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@amiticia/baileys-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@amiticia/baileys-client")>();
  return { ...actual, startConnection: vi.fn() };
});
vi.mock("../webhooks/delivery.ts", () => ({ dispatchInbound: vi.fn() }));
vi.mock("../inbound-bus.ts", () => ({ emitInbound: vi.fn() }));

import {
  getChats,
  getDb,
  getMessagesWithDateFilter,
  initializeDatabase,
  recordJidMapping,
  recordJidPair,
  resetDatabase,
  resolveCanonicalJid,
} from "../database.ts";
import { jidAliases, messages } from "../db/schema.ts";
import { emitInbound } from "../inbound-bus.ts";
import { dispatchInbound } from "../webhooks/delivery.ts";
import { captureInboundHooks } from "./helpers/inbound-hooks.ts";
import { recordingLogger } from "./helpers/recording-logger.ts";

const STATUS = "status@broadcast";
const PN = "551100000016@s.whatsapp.net";
const LID = "10000000000007@lid";

const { logger, lines } = recordingLogger();
const captureHooks = () => captureInboundHooks(logger);

function statusPost(id: string, fromMe = false) {
  return {
    key: { id, remoteJid: STATUS, remoteJidAlt: LID, participant: PN, fromMe },
    message: { conversation: "a private story" },
    messageTimestamp: 1_780_000_000,
  } as never;
}

function textMessage(id: string, remoteJid: string) {
  return {
    key: { id, remoteJid, fromMe: false },
    message: { conversation: "hello" },
    messageTimestamp: 1_780_000_000,
  } as never;
}

const storedMessages = () => getDb().select().from(messages).all();
const storedAliases = () => getDb().select().from(jidAliases).all();
const chatJids = () => getChats().map((c) => c.jid);

describe("status posts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lines.length = 0;
    initializeDatabase(":memory:");
  });
  afterEach(() => {
    resetDatabase();
  });

  it("does not store, announce or link a status post that arrives live", async () => {
    const hooks = await captureHooks();

    await hooks.onMessageUpsert?.([statusPost("s1"), statusPost("s2", true)], "notify");

    expect(storedMessages()).toEqual([]);
    expect(chatJids()).toEqual([]);
    expect(storedAliases()).toEqual([]);
    expect(emitInbound).not.toHaveBeenCalled();
    expect(dispatchInbound).not.toHaveBeenCalled();
    expect(lines.join("")).not.toContain("a private story");
  });

  it("does not store status posts or their chat from history sync", async () => {
    const hooks = await captureHooks();

    await hooks.onHistorySync?.({
      chats: [
        { id: STATUS, name: "Status" },
        { id: LID, name: "Ana" },
      ],
      contacts: [],
      messages: [statusPost("s1"), statusPost("s2", true)],
    } as never);

    expect(storedMessages()).toEqual([]);
    expect(chatJids()).toEqual([LID]);
    expect(storedAliases()).toEqual([]);
  });

  it("does not create the status chat on a chat update", async () => {
    const hooks = await captureHooks();

    await hooks.onChatsUpdate?.([{ id: STATUS, conversationTimestamp: 1_780_000_000 }]);

    expect(chatJids()).toEqual([]);
  });

  it("still stores a contact's own message when an old database links status posts to that contact", async () => {
    // The wrong rows an earlier version wrote (issue #77).
    for (const jid of [STATUS, LID]) {
      getDb()
        .insert(jidAliases)
        .values({ jid, canonicalJid: LID, pnJid: STATUS, lidJid: LID, updatedAt: "2026-01-01" })
        .run();
    }
    const hooks = await captureHooks();

    await hooks.onMessageUpsert?.([textMessage("m1", LID), statusPost("s1")], "notify");

    expect(getMessagesWithDateFilter(LID).map((m) => m.id)).toEqual(["m1"]);
  });

  it("still stores a message from a broadcast list", async () => {
    const hooks = await captureHooks();

    await hooks.onMessageUpsert?.([textMessage("b1", "1600000000@broadcast")], "notify");

    expect(getMessagesWithDateFilter("1600000000@broadcast").map((m) => m.id)).toEqual(["b1"]);
  });

  describe("links only a person's phone address and LID", () => {
    it.each([
      ["status", STATUS],
      ["broadcast list", "1600000000@broadcast"],
      ["group", "123456789@g.us"],
      ["news channel", "123456789@newsletter"],
    ])("ignores a %s", (_kind, jid) => {
      recordJidMapping(jid, LID);
      recordJidMapping(PN, jid);
      recordJidPair(jid, LID);
      recordJidPair(LID, jid);

      expect(storedAliases()).toEqual([]);
      expect(resolveCanonicalJid(jid)).toBe(jid);
    });

    it.each([
      ["a valid pair", PN, LID],
      ["a hosted pair", "551100000016@hosted", "10000000000007@hosted.lid"],
    ])("links %s", (_kind, pn, lid) => {
      recordJidMapping(pn, lid);

      expect(resolveCanonicalJid(pn)).toBe(lid);
    });
  });
});
