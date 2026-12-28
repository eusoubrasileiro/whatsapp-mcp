/** Reads a message edit out of a `messages.update` entry. */

import { type BaileysClientHooks, parseMessage } from "@amiticia/baileys-client";

type MessagesUpdate = Parameters<NonNullable<BaileysClientHooks["onMessagesUpdate"]>>[0][number];

export interface MessageEdit {
  id: string;
  chat_jid: string;
  /** Who made the edit, to compare with the author of the stored message. */
  sender: string | null;
  is_from_me: boolean;
  content: string;
  edited_at: Date;
}

/**
 * The edit in this entry, or null when it is something else: a receipt, a
 * deletion, or a media re-upload, which carries the plain message and no
 * `editedMessage`.
 */
export function readMessageEdit({ key, update }: MessagesUpdate): MessageEdit | null {
  const message = update.message?.editedMessage?.message;
  if (!message) return null;

  const parsed = parseMessage({ key, message, messageTimestamp: update.messageTimestamp });
  if (!parsed) return null;

  return {
    id: parsed.id,
    chat_jid: parsed.chat_jid,
    sender: parsed.sender,
    is_from_me: parsed.is_from_me,
    content: parsed.content,
    edited_at: parsed.timestamp,
  };
}
