/**
 * Applies an edit WhatsApp reported to the message already stored.
 *
 * Lives outside `database.ts` because that file is frozen at its current size
 * by the quality-gate ratchet.
 */

import type { MessageEdit } from "@amiticia/baileys-client";
import { and, eq, inArray, sql } from "drizzle-orm";

import { getAliasGroup, getDb, resolveCanonicalJid } from "../database.ts";
import { messages } from "./schema.ts";

/**
 * Replace the text of the edited message and keep the first one in
 * `original_content`. Returns false, changing nothing, when the message is not
 * stored, when a newer edit was already applied, or when the edit does not come
 * from the author: WhatsApp's own apps refuse that one too, and here it would
 * let any group member rewrite what somebody else said.
 */
export function applyMessageEdit(edit: MessageEdit): boolean {
  const target = and(
    eq(messages.id, edit.id),
    inArray(messages.chatJid, getAliasGroup(edit.chat_jid)),
  );
  const row = getDb()
    .select({ sender: messages.sender, isFromMe: messages.isFromMe, editedAt: messages.editedAt })
    .from(messages)
    .where(target)
    .get();
  if (!row) return false;

  const sameAuthor =
    row.isFromMe === edit.is_from_me &&
    (edit.is_from_me ||
      (row.sender !== null &&
        edit.sender !== null &&
        resolveCanonicalJid(row.sender) === resolveCanonicalJid(edit.sender)));
  const editedAt = edit.edited_at.toISOString();
  if (!sameAuthor || (row.editedAt !== null && row.editedAt > editedAt)) return false;

  getDb()
    .update(messages)
    .set({
      content: edit.content,
      originalContent: sql`COALESCE(${messages.originalContent}, ${messages.content})`,
      editedAt,
    })
    .where(target)
    .run();
  return true;
}
