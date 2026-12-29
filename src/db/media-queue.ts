/**
 * Which media is still to be saved. There is no separate queue: a message with media and no
 * `media_object_key` is waiting, so nothing is lost in a restart. The columns written here only
 * hold what a failed try adds.
 */

import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  notInArray,
  or,
  sql,
} from "drizzle-orm";

import { getAliasGroup, getDb, getMessageById, type Message } from "../database.ts";
import { LARGE_FILE_BYTES } from "../media-size.ts";
import { chatIsOn, estimatedBytes, fromAChat, SAVED_TYPES } from "./media-chats.ts";
import { messages } from "./schema.ts";

export interface PendingMedia {
  message: Message;
  attempts: number;
  /** The stated size, or what a file without one is counted as. */
  size: number;
}

/** Large files and the others are taken separately, so that neither waits for the other. */
export type Lane = "small" | "large";

interface Due {
  now: Date;
  since: Date;
  /** The owner's limit: a file stated larger is left out. */
  maxBytes: number;
  lane: Lane;
}

/** Media that is waiting and due, in a chat that is on. */
const due = ({ now, since, maxBytes, lane }: Due) => [
  gt(messages.timestamp, since.toISOString()),
  inArray(messages.mediaType, SAVED_TYPES),
  isNotNull(messages.mediaKey),
  isNotNull(messages.directPath),
  isNull(messages.mediaObjectKey),
  isNull(messages.mediaSaveEnded),
  or(isNull(messages.mediaSaveNextAt), lte(messages.mediaSaveNextAt, now.toISOString())),
  or(isNull(messages.fileLength), lte(messages.fileLength, maxBytes)),
  lane === "large"
    ? sql`${estimatedBytes()} > ${LARGE_FILE_BYTES}`
    : sql`${estimatedBytes()} <= ${LARGE_FILE_BYTES}`,
  fromAChat(),
  chatIsOn(),
];

/** The newest due message of a lane whose file fits, leaving out the ids in `except`. */
export function nextMediaToSave(
  limits: Due & { fits: number; except: string[] },
): PendingMedia | null {
  const row = getDb()
    .select({
      id: messages.id,
      chat: messages.chatJid,
      attempts: messages.mediaSaveAttempts,
      size: estimatedBytes(),
    })
    .from(messages)
    .where(
      and(
        ...due(limits),
        sql`${estimatedBytes()} <= ${limits.fits}`,
        notInArray(messages.id, limits.except),
      ),
    )
    .orderBy(desc(messages.timestamp))
    .limit(1)
    .get();
  const message = row?.id && row.chat ? getMessageById(row.id, row.chat) : null;
  return message && row ? { message, attempts: row.attempts ?? 0, size: row.size } : null;
}

/** The ids of the due messages of a lane whose file does not fit. */
export function mediaTooBigForDisk(limits: Due & { fits: number }): string[] {
  return getDb()
    .select({ id: messages.id })
    .from(messages)
    .where(and(...due(limits), sql`${estimatedBytes()} > ${limits.fits}`))
    .all()
    .map((row) => row.id as string);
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
