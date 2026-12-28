/**
 * The chats where the other side wrote last and nobody answered yet.
 *
 * Lives outside `database.ts` because that file is frozen at its current size
 * by the quality-gate ratchet.
 */

import { type SQL, sql } from "drizzle-orm";

import { isClosingMessage } from "../closing-message.ts";
import { getDb } from "../database.ts";
import { chatDisplayName } from "./chat-display-name.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Addresses of people. An allow-list, so news channels (`@newsletter`), status
 * posts (`@broadcast`) and any kind WhatsApp adds later stay out.
 */
export const PERSON_SUFFIXES = ["@s.whatsapp.net", "@lid", "@hosted", "@hosted.lid"];

export interface UnansweredQuery {
  now: Date;
  /** Only chats whose last message is at most this many days old. */
  days: number;
  includeGroups: boolean;
  /** Keep chats where everything that waits is a closing ("ok", "obrigado"). */
  includeClosings: boolean;
}

export interface UnansweredChat {
  jid: string;
  name: string | null;
  /** Messages received since our last one. */
  waiting_count: number;
  /** When the first of them arrived (ISO 8601). */
  waiting_since: string;
  last_message: string;
  last_message_time: string;
  last_sender: string | null;
}

/**
 * True when nothing that waits asks for an answer. All of it has to be a
 * closing: "How much is it?" followed by "Obrigada" is still a question.
 */
function onlyClosings(chat: UnansweredChat): boolean {
  if (!isClosingMessage(chat.last_message)) return false;
  const rows = getDb().all<{ content: string }>(sql`
    SELECT content FROM messages
    WHERE chat_jid = ${chat.jid} AND is_from_me = 0 AND timestamp >= ${chat.waiting_since}`);
  return rows.every((row) => isClosingMessage(row.content));
}

/** Most recent first. */
export function listUnanswered(query: UnansweredQuery): UnansweredChat[] {
  const suffixes = query.includeGroups ? [...PERSON_SUFFIXES, "@g.us"] : PERSON_SUFFIXES;
  const kinds: SQL = sql.join(
    suffixes.map((suffix) => sql`m.chat_jid LIKE ${`%${suffix}`}`),
    sql` OR `,
  );
  const oldest = new Date(query.now.getTime() - query.days * DAY_MS).toISOString();

  const chats = getDb().all<UnansweredChat>(sql`
    WITH ours AS (
      SELECT chat_jid, MAX(timestamp) AS last_time
      FROM messages WHERE is_from_me = 1 GROUP BY chat_jid
    ),
    waiting AS (
      SELECT m.chat_jid, m.content, m.sender, m.timestamp,
        COUNT(*) OVER chat AS waiting_count,
        MIN(m.timestamp) OVER chat AS waiting_since,
        ROW_NUMBER() OVER (
          PARTITION BY m.chat_jid ORDER BY m.timestamp DESC, m.rowid DESC
        ) AS recency
      FROM messages m LEFT JOIN ours ON ours.chat_jid = m.chat_jid
      WHERE m.is_from_me = 0
        AND (ours.last_time IS NULL OR m.timestamp > ours.last_time)
        AND (${kinds})
      WINDOW chat AS (PARTITION BY m.chat_jid)
    )
    SELECT chats.jid AS jid, ${chatDisplayName()} AS name,
      waiting.waiting_count, waiting.waiting_since,
      waiting.content AS last_message, waiting.timestamp AS last_message_time,
      waiting.sender AS last_sender
    FROM waiting JOIN chats ON chats.jid = waiting.chat_jid
    WHERE waiting.recency = 1 AND waiting.timestamp >= ${oldest}
    ORDER BY waiting.timestamp DESC`);

  return query.includeClosings ? chats : chats.filter((chat) => !onlyClosings(chat));
}
