/** Keeps the transcript of a voice note, or the description of an image, on its message. */

import { and, eq, inArray } from "drizzle-orm";

import { getAliasGroup, getDb } from "../database.ts";
import { messages } from "./schema.ts";

export interface MediaText {
  /** Empty for a voice note in which nobody speaks. */
  text: string;
  model: string;
  duration_s?: number;
}

export function saveMediaText(target: { id: string; chat_jid: string }, made: MediaText): void {
  getDb()
    .update(messages)
    .set({
      mediaText: made.text,
      mediaTextModel: made.model,
      mediaTextSeconds: made.duration_s ?? null,
    })
    .where(
      and(eq(messages.id, target.id), inArray(messages.chatJid, getAliasGroup(target.chat_jid))),
    )
    .run();
}
