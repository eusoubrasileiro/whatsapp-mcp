import { createHash } from "node:crypto";
import type { Message } from "../../database.ts";
import { makeMessage } from "./make-message.ts";

/** A voice note received a minute before `now`, whose bytes are `bytes`. Override anything. */
export function mediaMessage(
  id: string,
  chat: string,
  bytes: Buffer,
  now: Date,
  overrides: Partial<Message> = {},
): Message {
  return makeMessage({
    id,
    chat_jid: chat,
    sender: chat,
    content: "[Audio]",
    timestamp: new Date(now.getTime() - 60_000),
    media_type: "ptt",
    mimetype: "audio/ogg; codecs=opus",
    media_key: "a2V5",
    direct_path: `/v/${id}`,
    file_length: bytes.length,
    file_sha256: createHash("sha256").update(bytes).digest("base64"),
    ...overrides,
  });
}
