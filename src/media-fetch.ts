/**
 * The one way a message's media is fetched from WhatsApp and put in the media store.
 *
 * The autosaver, `download_media` and voice-note transcription all want the same file, often at
 * the same moment (a voice note arrives and all three start). They share one download here.
 */

import { createHash } from "node:crypto";
import type { MediaType } from "@amiticia/baileys-client";
import type { Logger } from "pino";
import { updateMessageMediaObjectKey } from "./database.ts";
import { putMedia } from "./storage.ts";

/** Satisfied by a stored `Message` row and by a freshly parsed message. */
export interface FetchableMedia {
  id: string;
  chat_jid: string;
  is_from_me: boolean;
  media_type?: string | null;
  mimetype?: string | null;
  media_key?: string | null;
  direct_path?: string | null;
  media_url?: string | null;
  file_sha256?: string | null;
}

export interface MediaDownloadRequest {
  logger: Logger;
  mediaKey: string;
  directPath: string;
  mediaUrl: string | null;
  mediaType: MediaType;
  mimetype: string | null;
  chatJid: string;
  messageId: string;
  fromMe: boolean;
  /** When false, an expired file is reported as such instead of asking the phone to upload it again. */
  askPhone?: boolean;
}

/** `downloadMedia` of `whatsapp.ts`, handed in so this module does not depend on the connection. */
export type MediaDownloader = (
  request: MediaDownloadRequest,
) => Promise<{ buffer: Buffer; ext: string }>;

export interface FetchMediaOptions {
  download: MediaDownloader;
  logger: Logger;
  /** Put the file in the media store and record its key on the message. */
  store: boolean;
  askPhone?: boolean;
  /** Refuse bytes that do not match the hash WhatsApp sent with the message. */
  verify?: boolean;
}

export interface FetchedMedia {
  buffer: Buffer;
  ext: string;
  /** Null when `store` was off or the store failed (then `storeError` says why). */
  stored: { key: string; url: string } | null;
  storeError?: unknown;
}

const inFlight = new Map<string, Promise<FetchedMedia>>();

export function fetchMedia(msg: FetchableMedia, options: FetchMediaOptions): Promise<FetchedMedia> {
  const id = JSON.stringify([msg.chat_jid, msg.id]);
  const running = inFlight.get(id);
  if (running) {
    // The running one may not store, or may not ask the phone; then this caller still has to.
    return running.then(
      (got) => (options.store && !got.stored ? fetchMedia(msg, options) : got),
      (err) => {
        if (options.askPhone === false) throw err;
        return fetchMedia(msg, options);
      },
    );
  }
  const run = fetchOnce(msg, options).finally(() => inFlight.delete(id));
  inFlight.set(id, run);
  return run;
}

async function fetchOnce(msg: FetchableMedia, options: FetchMediaOptions): Promise<FetchedMedia> {
  const { download, logger, store, askPhone = true, verify = false } = options;
  if (!msg.media_key || !msg.direct_path || !msg.media_type) {
    throw new Error(`Message ${msg.id} has no downloadable media.`);
  }
  const { buffer, ext } = await download({
    logger,
    mediaKey: msg.media_key,
    directPath: msg.direct_path,
    mediaUrl: msg.media_url ?? null,
    mediaType: msg.media_type as MediaType,
    mimetype: msg.mimetype ?? null,
    chatJid: msg.chat_jid,
    messageId: msg.id,
    fromMe: Boolean(msg.is_from_me),
    askPhone,
  });
  if (verify && msg.file_sha256) {
    const hash = createHash("sha256").update(buffer).digest("base64");
    if (hash !== msg.file_sha256) {
      throw new Error(
        `Media of message ${msg.id} does not match its hash (${buffer.length} bytes).`,
      );
    }
  }
  if (!store) return { buffer, ext, stored: null };

  try {
    const stored = await putMedia({
      chatJid: msg.chat_jid,
      messageId: msg.id,
      ext,
      mimetype: msg.mimetype ?? "application/octet-stream",
      buffer,
    });
    updateMessageMediaObjectKey(msg.id, msg.chat_jid, stored.key);
    return { buffer, ext, stored };
  } catch (storeError) {
    logger.warn({ err: storeError, msgId: msg.id }, "Media downloaded but not stored");
    return { buffer, ext, stored: null, storeError };
  }
}
