/**
 * What deleting a chat's saved files reads and writes. A deleted file leaves its message with no
 * key and `media_save_ended = 'deleted'`, so it is not saved again by itself. Writes go straight
 * to the database and throw: a row that was not cleared must be reported.
 */

import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";

import { getAliasGroup, getDb } from "../database.ts";
import { messages } from "./schema.ts";

/** The files of the chat at `address`, counted as the media list counts them. */
export function mediaChatTotals(address: string): { files: number; bytes: number } {
  return getDb()
    .select({
      files: sql<number>`COUNT(${messages.mediaObjectKey})`,
      bytes: sql<number>`TOTAL(CASE WHEN ${messages.mediaObjectKey} IS NOT NULL THEN ${messages.fileLength} END)`,
    })
    .from(messages)
    .where(inArray(messages.chatJid, getAliasGroup(address)))
    .get() as { files: number; bytes: number };
}

export function savedFilesOf(address: string, limit: number): { id: string; key: string }[] {
  return getDb()
    .select({ id: messages.id, key: messages.mediaObjectKey })
    .from(messages)
    .where(
      and(inArray(messages.chatJid, getAliasGroup(address)), isNotNull(messages.mediaObjectKey)),
    )
    .limit(limit)
    .all() as { id: string; key: string }[];
}

/** By id and key, so it finds the row under whatever address it has by now. */
export function markMediaDeleted(id: string, key: string): void {
  getDb()
    .update(messages)
    .set({ mediaObjectKey: null, mediaSaveEnded: "deleted" })
    .where(and(eq(messages.id, id), eq(messages.mediaObjectKey, key)))
    .run();
}

export function wasMediaDeleted(message: { id: string; chat_jid: string }): boolean {
  const row = getDb()
    .select({ ended: messages.mediaSaveEnded })
    .from(messages)
    .where(
      and(
        eq(messages.id, message.id),
        inArray(messages.chatJid, getAliasGroup(message.chat_jid)),
        eq(messages.mediaSaveEnded, "deleted"),
      ),
    )
    .get();
  return row !== undefined;
}
