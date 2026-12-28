import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock(import("@amiticia/baileys-client"), async (importOriginal) => ({
  ...(await importOriginal()),
  startConnection: vi.fn(),
}));

import { getDb, getMessageById, initializeDatabase, resetDatabase } from "../database.ts";
import { messages } from "../db/schema.ts";
import { captureInboundHooks } from "./helpers/inbound-hooks.ts";

const GROUP = "123@g.us";
const key = { id: "m1", remoteJid: GROUP, participant: "111@lid", fromMe: false };
const EDITED_AT = 1_700_000_060;

let hooks: Awaited<ReturnType<typeof captureInboundHooks>>;

const update = (change: unknown) => hooks.onMessagesUpdate!([{ key, update: change }] as never);
const row = () => getDb().select().from(messages).get();

beforeEach(async () => {
  initializeDatabase(":memory:");
  hooks = await captureInboundHooks(pino({ level: "silent" }));
  await hooks.onMessageUpsert!(
    [{ key, message: { conversation: "R$ 100" }, messageTimestamp: 1_700_000_000 } as never],
    "notify",
  );
});
afterEach(() => {
  resetDatabase();
});

describe("messages.update", () => {
  it("reads the new text, author and time of an edit", async () => {
    await update({
      message: {
        editedMessage: { message: { extendedTextMessage: { text: "R$ 90" } } },
      },
      messageTimestamp: EDITED_AT,
    });

    expect(getMessageById("m1", GROUP)).toMatchObject({
      content: "R$ 90",
      sender: "111@lid",
      edited: true,
    });
    expect(row()?.editedAt).toBe(new Date(EDITED_AT * 1000).toISOString());
  });

  it("ignores updates that are not edits", async () => {
    const before = row();

    await update({ status: 3 });
    await update({ message: null, messageStubType: 1 });
    await update({ message: { conversation: "re-uploaded" } });
    await update({ message: { editedMessage: { message: { protocolMessage: {} } } } });

    expect(row()).toEqual(before);
  });
});
