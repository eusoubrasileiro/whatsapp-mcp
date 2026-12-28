import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@amiticia/baileys-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@amiticia/baileys-client")>()),
  startConnection: vi.fn(),
}));

import {
  getMessageById,
  initializeDatabase,
  recordJidMapping,
  resetDatabase,
  storeContact,
} from "../database.ts";
import { formatDbMessageForJson } from "../formatters.ts";
import { captureInboundHooks } from "./helpers/inbound-hooks.ts";

const GROUP = "123@g.us";
const ANA = "111@lid";
const BIA = "222@lid";
const logger = pino({ level: "silent" });

let hooks: Awaited<ReturnType<typeof captureInboundHooks>>;

const wa = (id: string, message: unknown, key: Record<string, unknown> = {}, at = 1_700_000_000) =>
  ({
    key: { id, remoteJid: GROUP, participant: ANA, fromMe: false, ...key },
    message,
    messageTimestamp: at,
  }) as never;
const receive = (...messages: never[]) => hooks.onMessageUpsert!(messages, "notify");
const update = (id: string, change: unknown, key: Record<string, unknown> = {}) =>
  hooks.onMessagesUpdate!([
    { key: { id, remoteJid: GROUP, participant: ANA, fromMe: false, ...key }, update: change },
  ] as never);
const editTo = (text: string, at = 1_700_000_060) => ({
  message: { editedMessage: { message: { conversation: text } } },
  messageTimestamp: at,
});
const read = (id: string, chat = GROUP) => formatDbMessageForJson(getMessageById(id, chat)!);

beforeEach(async () => {
  initializeDatabase(":memory:");
  hooks = await captureInboundHooks(logger);
});
afterEach(() => {
  resetDatabase();
});

describe("edited messages", () => {
  it("reads as the new text, flagged, with the first text kept in the row", async () => {
    await receive(wa("m1", { conversation: "R$ 100" }));
    expect(read("m1")).not.toHaveProperty("edited");

    await update("m1", editTo("R$ 90"));
    await update("m1", editTo("R$ 80", 1_700_000_120));

    expect(read("m1")).toMatchObject({ content: "R$ 80", edited: true });
    expect(getMessageById("m1", GROUP)).toMatchObject({ original_content: "R$ 100" });
  });

  it("is not undone by a late replay of the original", async () => {
    await receive(wa("m1", { conversation: "R$ 100" }));
    await update("m1", editTo("R$ 90"));

    await hooks.onMessageUpsert!([wa("m1", { conversation: "R$ 100" })], "append");
    await hooks.onHistorySync!({
      chats: [],
      contacts: [],
      messages: [wa("m1", { conversation: "R$ 100" })],
      isLatest: true,
    });

    expect(read("m1")).toMatchObject({ content: "R$ 90", edited: true });
  });

  it("is not undone by an older edit that arrives late", async () => {
    await receive(wa("m1", { conversation: "R$ 100" }));
    await update("m1", editTo("R$ 80", 1_700_000_120));
    await update("m1", editTo("R$ 90", 1_700_000_060));

    expect(read("m1").content).toBe("R$ 80");
  });

  it("keeps the edit when Baileys merged it into the message it delivers", async () => {
    await receive(wa("m1", { conversation: "R$ 100" }));
    await receive(
      wa("m1", { editedMessage: { message: { conversation: "R$ 90" } } }, {}, 1_700_000_060),
    );
    await receive(wa("m1", { conversation: "R$ 100" }));

    const row = getMessageById("m1", GROUP)!;
    expect(row).toMatchObject({ content: "R$ 90", edited: true, original_content: "R$ 100" });
    expect(row.timestamp).toEqual(new Date(1_700_000_000_000));
  });

  it("ignores the update Baileys sends after a media re-upload", async () => {
    await receive(wa("m1", { imageMessage: { caption: "menu", mimetype: "image/jpeg" } }));
    await update("m1", { message: { imageMessage: { caption: "other", url: "https://fresh" } } });

    expect(read("m1")).toMatchObject({ content: "[Image] menu" });
    expect(read("m1")).not.toHaveProperty("edited");
  });

  it("refuses an edit of somebody else's message", async () => {
    await receive(wa("m1", { conversation: "R$ 100" }));

    await update("m1", editTo("R$ 1"), { participant: BIA });
    await update("m1", editTo("R$ 1"), { participant: undefined, fromMe: true });

    expect(read("m1")).toMatchObject({ content: "R$ 100" });
  });

  it("accepts an edit whose author is the same person under the other address", async () => {
    recordJidMapping("5511@s.whatsapp.net", ANA);
    await receive(wa("m1", { conversation: "R$ 100" }));

    await update("m1", editTo("R$ 90"), { participant: "5511@s.whatsapp.net" });

    expect(read("m1").content).toBe("R$ 90");
  });

  it("applies our own edit made on the phone", async () => {
    const mine = { remoteJid: ANA, participant: undefined, fromMe: true };
    await receive(wa("m1", { conversation: "R$ 100" }, mine));
    await update("m1", editTo("R$ 90"), mine);

    expect(read("m1", ANA)).toMatchObject({ content: "R$ 90", edited: true, is_from_me: true });
  });

  it("does nothing for a message that was never stored", async () => {
    await update("ghost", editTo("x"));

    expect(getMessageById("ghost", GROUP)).toBeNull();
  });
});

describe("quoted replies", () => {
  const reply = (id: string, text: string, contextInfo: Record<string, unknown>) =>
    wa(id, { extendedTextMessage: { text, contextInfo } }, { participant: BIA });

  it("names the message a group reply answers", async () => {
    storeContact({ jid: ANA, name: "Ana" });
    await receive(wa("q1", { conversation: "Friday?" }));
    await receive(
      reply("r1", "yes", {
        stanzaId: "q1",
        participant: ANA,
        quotedMessage: { conversation: "Friday?" },
      }),
    );

    expect(read("r1")).toMatchObject({
      content: "yes",
      reply_to: { id: "q1", sender_jid: ANA, sender_display: "Ana", excerpt: "Friday?" },
    });
    expect(read("q1").reply_to).toBeNull();
  });

  it("says Me when the reply answers our own message", async () => {
    await receive(wa("q1", { conversation: "Friday?" }, { participant: "999@lid", fromMe: true }));
    await receive(reply("r1", "yes", { stanzaId: "q1", participant: "999@lid" }));

    // No quoted text came with the reply: the excerpt falls back to the stored message.
    expect(read("r1").reply_to).toMatchObject({ sender_display: "Me", excerpt: "Friday?" });
  });

  it("keeps the quote of a message we never stored", async () => {
    await receive(
      reply("r1", "yes", {
        stanzaId: "old",
        participant: ANA,
        quotedMessage: { conversation: "From before" },
      }),
    );

    expect(read("r1").reply_to).toEqual({
      id: "old",
      sender_jid: ANA,
      sender_display: "111",
      excerpt: "From before",
    });
  });
});
