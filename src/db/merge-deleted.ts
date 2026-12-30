/**
 * Before a merge of two addresses drops the stale copy of a message that exists under both: its
 * `deleted` mark and its text pass to the kept copy, where that one holds no file, so the file is
 * not fetched again and no text is lost. A mark or text of the kept copy stays.
 */

import type Database from "better-sqlite3";

export function passDeletedMark(
  sqlite: Database.Database,
  staleJid: string,
  canonicalJid: string,
): void {
  sqlite
    .prepare(
      `UPDATE messages SET
         media_save_ended = COALESCE(messages.media_save_ended, 'deleted'),
         media_text = COALESCE(messages.media_text, stale.media_text),
         media_text_model = IIF(messages.media_text IS NULL, stale.media_text_model, messages.media_text_model),
         media_text_seconds = IIF(messages.media_text IS NULL, stale.media_text_seconds, messages.media_text_seconds)
       FROM messages AS stale
       WHERE messages.chat_jid = ? AND stale.chat_jid = ? AND stale.id = messages.id
         AND stale.media_save_ended = 'deleted' AND messages.media_object_key IS NULL`,
    )
    .run(canonicalJid, staleJid);
}
