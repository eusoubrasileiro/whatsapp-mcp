import {
  isJidGroup,
  jidNormalizedUser,
  normalizeMessageContent,
  type WAMessage,
  type WAMessageKey,
} from "@whiskeysockets/baileys";
import qrcode from "qrcode-terminal";
import { extractMessageContent } from "./message-content.ts";
import type { MediaInfo, ParsedMessage } from "./types.ts";

// --- JID helpers ---

export function phoneToJid(phone: string): string {
  const cleaned = phone.replace(/[^0-9]/g, "");
  return `${cleaned}@s.whatsapp.net`;
}

export function normalizeJid(jid: string): string {
  return jidNormalizedUser(jid);
}

export function isGroupJid(jid: string): boolean {
  return isJidGroup(jid) ?? false;
}

/** True for privacy LID JIDs (`<id>@lid`), false for phone-number/group JIDs. */
export function isLidJid(jid: string): boolean {
  return jid.endsWith("@lid");
}

// --- QR code ---

export function generateAsciiQR(data: string): Promise<string> {
  return new Promise((resolve) => {
    qrcode.generate(data, { small: true }, (qr: string) => {
      resolve(qr);
    });
  });
}

// --- Media ---

function uint8ArrayToBase64(arr: Uint8Array | Buffer | null | undefined): string | null {
  if (!arr) return null;
  return Buffer.from(arr).toString("base64");
}

export const mimetypeToExtension: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/3gpp": "3gp",
  "audio/ogg": "ogg",
  "audio/ogg; codecs=opus": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/zip": "zip",
  "text/plain": "txt",
};

export function extractMediaInfo(message: WAMessage["message"]): MediaInfo | null {
  if (!message) return null;

  const mediaTypes = [
    { key: "imageMessage" as const, type: "image" },
    { key: "videoMessage" as const, type: "video" },
    { key: "audioMessage" as const, type: "audio" },
    { key: "documentMessage" as const, type: "document" },
    { key: "stickerMessage" as const, type: "sticker" },
  ];

  for (const { key, type } of mediaTypes) {
    const media = message[key];
    if (!media) continue;

    let mediaType = type;
    if (key === "audioMessage" && (media as any).ptt === true) {
      mediaType = "ptt";
    }

    return {
      media_type: mediaType,
      mimetype: (media as any).mimetype ?? null,
      media_key: uint8ArrayToBase64((media as any).mediaKey),
      direct_path: (media as any).directPath ?? null,
      media_url: (media as any).url ?? null,
      file_length: (media as any).fileLength ? Number((media as any).fileLength) : null,
      file_sha256: uint8ArrayToBase64((media as any).fileSha256),
      file_enc_sha256: uint8ArrayToBase64((media as any).fileEncSha256),
    };
  }

  return null;
}

// --- Message parsing ---

const QUOTE_EXCERPT_CHARS = 200;

/** Author of a message: the group participant, the 1:1 contact, or null for our own 1:1 message. */
function senderOf(key: WAMessageKey): string | null {
  const isGroup = isJidGroup(key.remoteJid ?? undefined);
  if (key.fromMe && !isGroup) return null;
  const jid = key.participant || (key.fromMe || isGroup ? null : key.remoteJid);
  return jid ? jidNormalizedUser(jid) : null;
}

function timestampToDate(seconds: WAMessage["messageTimestamp"]): Date {
  return new Date(seconds != null ? Number(seconds) * 1000 : Date.now());
}

function excerpt(text: string): string {
  const chars = [...text];
  return chars.length > QUOTE_EXCERPT_CHARS
    ? `${chars.slice(0, QUOTE_EXCERPT_CHARS).join("")}…`
    : text;
}

type QuoteFields = Pick<ParsedMessage, "quoted_id" | "quoted_sender" | "quoted_text">;

/** The quote lives in the `contextInfo` of whichever content type carries the reply. */
function extractQuote(message: NonNullable<WAMessage["message"]>): QuoteFields {
  for (const part of Object.values(message)) {
    const context = part?.contextInfo;
    if (!context?.stanzaId) continue;
    const text = extractMessageContent(normalizeMessageContent(context.quotedMessage));
    return {
      quoted_id: context.stanzaId,
      quoted_sender: context.participant ? jidNormalizedUser(context.participant) : null,
      quoted_text: text ? excerpt(text) : null,
    };
  }
  return { quoted_id: null, quoted_sender: null, quoted_text: null };
}

export function parseMessage(msg: WAMessage): ParsedMessage | null {
  if (!msg.message || !msg.key?.remoteJid) {
    return null;
  }

  const message = normalizeMessageContent(msg.message);
  if (!message) return null;

  const content = extractMessageContent(message);
  if (!content) return null;

  const mediaInfo = extractMediaInfo(message);

  const addressingMode = msg.key.addressingMode;

  return {
    id: msg.key.id!,
    chat_jid: msg.key.remoteJid,
    sender: senderOf(msg.key),
    chat_jid_alt: msg.key.remoteJidAlt ?? null,
    sender_alt: msg.key.participantAlt ? jidNormalizedUser(msg.key.participantAlt) : null,
    addressing_mode: addressingMode === "pn" || addressingMode === "lid" ? addressingMode : null,
    key_participant: msg.key.participant || null,
    content,
    timestamp: timestampToDate(msg.messageTimestamp),
    is_from_me: msg.key.fromMe ?? false,
    edited: Boolean(msg.message.editedMessage),
    ...extractQuote(message),
    media_type: mediaInfo?.media_type ?? null,
    mimetype: mediaInfo?.mimetype ?? null,
    media_key: mediaInfo?.media_key ?? null,
    direct_path: mediaInfo?.direct_path ?? null,
    media_url: mediaInfo?.media_url ?? null,
    file_length: mediaInfo?.file_length ?? null,
    file_sha256: mediaInfo?.file_sha256 ?? null,
    file_enc_sha256: mediaInfo?.file_enc_sha256 ?? null,
  };
}
