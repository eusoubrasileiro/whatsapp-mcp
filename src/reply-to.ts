/** The message a reply answers, as the read tools, webhooks and `follow_chat` show it. */

import { getContactName, getMessageById, type Message } from "./database.ts";

export interface ReplyTo {
  id: string;
  sender_jid: string | null;
  sender_display: string;
  /** Start of the quoted text, or a label such as `[Audio]`. */
  excerpt: string | null;
}

type Quoting = Pick<Message, "chat_jid" | "quoted_id" | "quoted_sender" | "quoted_text">;

export function describeReplyTo(msg: Quoting): ReplyTo | null {
  if (!msg.quoted_id) return null;

  const quoted = getMessageById(msg.quoted_id, msg.chat_jid);
  const sender = msg.quoted_sender ?? quoted?.sender ?? null;
  const name = sender ? (getContactName(sender) ?? sender.split("@")[0]) : "Unknown";
  return {
    id: msg.quoted_id,
    sender_jid: sender,
    sender_display: quoted?.is_from_me ? "Me" : name,
    excerpt: msg.quoted_text ?? quoted?.content ?? null,
  };
}
