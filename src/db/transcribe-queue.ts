/**
 * Which audios are still to be transcribed, and how much was transcribed this month. There is no
 * separate queue: a person's saved audio without a text is waiting, so nothing is lost in a restart.
 *
 * Both what a failed try adds and the monthly count are kept in `schema_meta`. Writes go straight
 * to the database, not through `setMetaValue`, because that one swallows errors: a try or a count
 * that is silently lost would let the same audio be paid for without end.
 */

import { and, desc, eq, gt, inArray, isNotNull, isNull, like, or, sql } from "drizzle-orm";

import { getDb, getMessageById, type Message } from "../database.ts";
import { messages, schemaMeta } from "./schema.ts";
import { PERSON_SUFFIXES } from "./unanswered.ts";

export const MAX_TRIES = 3;

const TRIES_PREFIX = "audio_autotranscribe_tries:";

export interface PendingAudio {
  message: Message;
  objectKey: string;
  attempts: number;
}

/** The newest audio of a chat with a person that is saved, has no text and is due. */
export function nextAudioToTranscribe(limits: { now: Date; since: Date }): PendingAudio | null {
  const attempts = sql<number | null>`json_extract(${schemaMeta.value}, '$.attempts')`;
  const nextAt = sql<string | null>`json_extract(${schemaMeta.value}, '$.nextAt')`;
  const row = getDb()
    .select({
      id: messages.id,
      chat: messages.chatJid,
      objectKey: messages.mediaObjectKey,
      attempts,
    })
    .from(messages)
    // By message id alone, so the count stays when a chat moves to another address.
    .leftJoin(schemaMeta, eq(schemaMeta.key, sql`${TRIES_PREFIX} || ${messages.id}`))
    .where(
      and(
        gt(messages.timestamp, limits.since.toISOString()),
        inArray(messages.mediaType, ["ptt", "audio"]),
        isNotNull(messages.mediaObjectKey),
        isNull(messages.mediaText),
        or(
          isNull(schemaMeta.key),
          sql`${attempts} < ${MAX_TRIES} AND ${nextAt} <= ${limits.now.toISOString()}`,
        ),
        or(...PERSON_SUFFIXES.map((suffix) => like(messages.chatJid, `%${suffix}`))),
      ),
    )
    .orderBy(desc(messages.timestamp))
    .limit(1)
    .get();
  if (!row?.id || !row.chat || !row.objectKey) return null;
  const message = getMessageById(row.id, row.chat);
  return message ? { message, objectKey: row.objectKey, attempts: row.attempts ?? 0 } : null;
}

function writeMeta(key: string, value: string): void {
  getDb()
    .insert(schemaMeta)
    .values({ key, value })
    .onConflictDoUpdate({ target: schemaMeta.key, set: { value } })
    .run();
}

/** Record a failed try. With no `nextAt` the audio was given up: `attempts` is then the maximum. */
export function recordTranscribeTry(
  message: { id: string },
  attempts: number,
  nextAt: Date | null,
): void {
  writeMeta(TRIES_PREFIX + message.id, JSON.stringify({ attempts, nextAt }));
}

/** One counter per calendar month in UTC, as the provider's own monthly limit. */
const monthKey = (at: Date): string =>
  `audio_autotranscribe_seconds:${at.toISOString().slice(0, 7)}`;

export function transcribedSeconds(at: Date): number {
  const row = getDb()
    .select({ value: schemaMeta.value })
    .from(schemaMeta)
    .where(eq(schemaMeta.key, monthKey(at)))
    .get();
  return Number(row?.value) || 0;
}

export function addTranscribedSeconds(at: Date, seconds: number): void {
  writeMeta(monthKey(at), String(transcribedSeconds(at) + seconds));
}
