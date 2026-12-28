/**
 * Which media is still to be saved. There is no separate queue: a message with media and no
 * `media_object_key` is waiting, so nothing is lost in a restart. The columns written here only
 * hold what a failed try adds.
 */

import { and, desc, eq, gt, inArray, isNotNull, isNull, lte, ne, notLike, or } from "drizzle-orm";

import { getAliasGroup, getDb, getMessageById, type Message } from "../database.ts";
import { messages } from "./schema.ts";

/** Stickers are left out: they carry no conversation. */
const SAVED_TYPES = ["audio", "ptt", "image", "video", "document"];

export interface PendingMedia {
  message: Message;
  attempts: number;
}

/** The newest message whose media is waiting and due. */
export function nextMediaToSave(limits: {
  now: Date;
  since: Date;
  maxBytes: number;
}): PendingMedia | null {
  const row = getDb()
    .select({ id: messages.id, chat: messages.chatJid, attempts: messages.mediaSaveAttempts })
    .from(messages)
    .where(
      and(
        gt(messages.timestamp, limits.since.toISOString()),
        inArray(messages.mediaType, SAVED_TYPES),
        isNotNull(messages.mediaKey),
        isNotNull(messages.directPath),
        isNull(messages.mediaObjectKey),
        isNull(messages.mediaSaveEnded),
        or(
          isNull(messages.mediaSaveNextAt),
          lte(messages.mediaSaveNextAt, limits.now.toISOString()),
        ),
        or(isNull(messages.fileLength), lte(messages.fileLength, limits.maxBytes)),
        ne(messages.chatJid, "status@broadcast"),
        notLike(messages.chatJid, "%@newsletter"),
      ),
    )
    .orderBy(desc(messages.timestamp))
    .limit(1)
    .get();
  const message = row?.id && row.chat ? getMessageById(row.id, row.chat) : null;
  return message ? { message, attempts: row?.attempts ?? 0 } : null;
}

/** Record a try that did not save the file: try again at `nextAt`, or never when it has `ended`. */
export function recordMediaSaveTry(
  message: { id: string; chat_jid: string },
  outcome: { attempts: number; nextAt: Date } | { attempts: number; ended: "gone" | "failed" },
): void {
  getDb()
    .update(messages)
    .set({
      mediaSaveAttempts: outcome.attempts,
      mediaSaveNextAt: "nextAt" in outcome ? outcome.nextAt.toISOString() : null,
      mediaSaveEnded: "ended" in outcome ? outcome.ended : null,
    })
    .where(
      and(eq(messages.id, message.id), inArray(messages.chatJid, getAliasGroup(message.chat_jid))),
    )
    .run();
}
