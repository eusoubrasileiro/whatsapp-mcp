/**
 * Presentation-layer formatters: convert database row types to plain JSON
 * objects suitable for MCP tool responses.
 *
 * Kept separate from mcp.ts so they can be tested without pulling in the
 * full FastMCP / server wiring, and to make the boundary between the
 * persistence layer and the transport layer explicit.
 */

import { type Chat as DbChat, type Message as DbMessage, getContactName } from "./database.ts";
import type { UnansweredChat } from "./db/unanswered.ts";
import { describeReplyTo } from "./reply-to.ts";

export function formatDbMessageForJson(msg: DbMessage) {
  const contactName = msg.sender ? getContactName(msg.sender) : null;
  const result: Record<string, unknown> = {
    id: msg.id,
    chat_jid: msg.chat_jid,
    chat_name: msg.chat_name ?? "Unknown Chat",
    sender_jid: msg.sender ?? null,
    sender_display:
      contactName ??
      (msg.sender ? msg.sender.split("@")[0] : null) ??
      (msg.is_from_me ? "Me" : "Unknown"),
    content: msg.content,
    timestamp: msg.timestamp.toISOString(),
    is_from_me: msg.is_from_me,
    reply_to: describeReplyTo(msg),
  };

  if (msg.edited) result.edited = true;

  if (msg.media_type) {
    result.media = {
      type: msg.media_type,
      mimetype: msg.mimetype,
      file_size: msg.file_length,
      downloaded: !!msg.media_object_key,
      object_key: msg.media_object_key ?? null,
      ...describeMediaText(msg),
    };
  }

  return result;
}

/** Kept apart from `content`, so nobody takes a transcript for something that was typed. */
function describeMediaText({ media_type, media_text }: DbMessage): Record<string, unknown> {
  if (!media_text) return {};
  if (media_type === "image") return { description: media_text.text };
  return media_text.text ? { transcription: media_text.text } : { no_speech: true };
}

export function formatDbChatForJson(chat: DbChat) {
  const lastSenderName = chat.last_sender ? getContactName(chat.last_sender) : null;
  return {
    jid: chat.jid,
    name: chat.name ?? chat.jid.split("@")[0] ?? "Unknown Chat",
    is_group: chat.jid.endsWith("@g.us"),
    last_message_time: chat.last_message_time?.toISOString() ?? null,
    last_message_preview: chat.last_message ?? null,
    last_sender_jid: chat.last_sender ?? null,
    last_sender_display:
      lastSenderName ??
      (chat.last_sender ? chat.last_sender.split("@")[0] : null) ??
      (chat.last_is_from_me ? "Me" : null),
    last_is_from_me: chat.last_is_from_me ?? null,
  };
}

export function formatUnansweredForJson(chat: UnansweredChat) {
  const { last_sender, ...rest } = chat;
  return {
    ...rest,
    name: chat.name ?? chat.jid.split("@")[0],
    is_group: chat.jid.endsWith("@g.us"),
    last_sender_display: last_sender
      ? (getContactName(last_sender) ?? last_sender.split("@")[0])
      : null,
  };
}
