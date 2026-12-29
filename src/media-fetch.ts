/**
 * The one way a message's media is fetched from WhatsApp and put in the media store.
 *
 * The autosaver, `download_media` and voice-note transcription all want the same file, often at
 * the same moment (a voice note arrives and all three start). They share one download here.
 *
 * The file goes to disk under `<data>/tmp-media` and to the store from there, so it does not
 * have to fit in memory. It is removed when the last caller sharing the download is done.
 */

import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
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
  /** Aborting it ends the download. */
  signal?: AbortSignal;
}

/** `downloadMedia` of `whatsapp.ts`, handed in so this module does not depend on the connection. */
export type MediaDownloader = (
  request: MediaDownloadRequest & {
    /** Where the whole file is to be written. */
    path: string;
  },
) => Promise<{ ext: string }>;

export interface FetchMediaOptions {
  download: MediaDownloader;
  logger: Logger;
  /** Put the file in the media store and record its key on the message. */
  store: boolean;
  askPhone?: boolean;
  /**
   * Asked while a download runs, each time its file has grown by another 64 MiB: false ends the
   * download with {@link NoRoomError}.
   */
  room?: () => Promise<boolean>;
  /** Asked with the size of the file: true to get its bytes in memory. */
  bytes?: (size: number) => boolean;
}

export interface FetchedMedia {
  /** Only for a caller whose `bytes` said yes. */
  buffer?: Buffer;
  ext: string;
  /** Null when `store` was off or the store failed (then `storeError` says why). */
  stored: { key: string; url: string } | null;
  storeError?: unknown;
}

interface Downloaded {
  ext: string;
  size: number;
}

/** One download and the callers that are reading from its file. */
interface Shared {
  path: string;
  askPhone: boolean;
  users: number;
  file: Promise<Downloaded>;
  stored?: Promise<{ key: string; url: string }> | undefined;
}

const CHECK_ROOM_EVERY_BYTES = 64 * 1024 * 1024;
const WATCH_MS = 200;

export class NoRoomError extends Error {
  constructor() {
    super("The disk has no room for the rest of this file");
  }
}

const inFlight = new Map<string, Shared>();

const tmpDir = (): string =>
  path.join(process.env.WHATSAPP_MCP_DATA_DIR || path.join(import.meta.dirname, ".."), "tmp-media");

async function makeTmpDir(): Promise<void> {
  const dir = tmpDir();
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  } catch (cause) {
    throw new Error(`Media cannot be saved: ${dir} is not writable`, { cause });
  }
}

/** The bytes written so far: the file itself and the partial files beside it. */
async function bytesOnDisk(target: string): Promise<number> {
  const names = await readdir(path.dirname(target));
  const sizes = await Promise.all(
    names
      .filter((name) => name.startsWith(path.basename(target)))
      // A partial file may be renamed between the listing and the look.
      .map((name) =>
        stat(path.join(path.dirname(target), name)).then(
          (s) => s.size,
          () => 0,
        ),
      ),
  );
  return sizes.reduce((sum, size) => sum + size, 0);
}

/** Run a download, ending it when `room` says that the disk cannot take more. */
async function whileThereIsRoom<T>(
  target: string,
  room: (() => Promise<boolean>) | undefined,
  download: (signal?: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!room) return download();
  const abort = new AbortController();
  let checkAt = CHECK_ROOM_EVERY_BYTES;
  const watch = async () => {
    const written = await bytesOnDisk(target);
    if (written < checkAt) return;
    checkAt = written + CHECK_ROOM_EVERY_BYTES;
    if (!(await room())) abort.abort(new NoRoomError());
  };
  // A reading that fails ends nothing: the next one decides.
  const timer = setInterval(() => void watch().catch(() => {}), WATCH_MS);
  try {
    return await download(abort.signal);
  } finally {
    clearInterval(timer);
  }
}

/** Removes what a restart left behind. Call before anything can download. */
export async function sweepMediaTmp(logger: Logger): Promise<void> {
  try {
    await rm(tmpDir(), { recursive: true, force: true });
    await makeTmpDir();
  } catch (err) {
    logger.error({ err }, "The temporary media directory could not be prepared");
  }
}

export async function fetchMedia(
  msg: FetchableMedia,
  options: FetchMediaOptions,
): Promise<FetchedMedia> {
  const id = JSON.stringify([msg.chat_jid, msg.id]);
  const shared = inFlight.get(id) ?? startDownload(id, msg, options);
  shared.users++;
  try {
    let file: Downloaded;
    try {
      file = await shared.file;
    } catch (err) {
      // The one that failed could not ask the phone; a caller that may still has to.
      if (shared.askPhone || options.askPhone === false) throw err;
      return await fetchMedia(msg, options);
    }
    let stored: FetchedMedia["stored"] = null;
    let storeError: unknown;
    if (options.store) {
      try {
        shared.stored ??= storeFile(msg, shared, file);
        stored = await shared.stored;
      } catch (err) {
        storeError = err;
        options.logger.warn({ err, msgId: msg.id }, "Media downloaded but not stored");
      }
    }
    const got: FetchedMedia = { ext: file.ext, stored };
    if (storeError) got.storeError = storeError;
    if (options.bytes?.(file.size)) got.buffer = await readFile(shared.path);
    return got;
  } finally {
    if (--shared.users === 0) {
      if (inFlight.get(id) === shared) inFlight.delete(id);
      await rm(shared.path, { force: true }).catch((err) =>
        options.logger.warn({ err }, "Temporary media file not removed"),
      );
    }
  }
}

function startDownload(id: string, msg: FetchableMedia, options: FetchMediaOptions): Shared {
  const target = path.join(tmpDir(), randomUUID());
  const file = downloadTo(target, msg, options);
  const shared: Shared = { path: target, askPhone: options.askPhone ?? true, users: 0, file };
  inFlight.set(id, shared);
  // A failed download is not joined: the next caller starts its own.
  file.catch(() => {
    if (inFlight.get(id) === shared) inFlight.delete(id);
  });
  return shared;
}

async function downloadTo(
  target: string,
  msg: FetchableMedia,
  { download, logger, askPhone = true, room }: FetchMediaOptions,
): Promise<Downloaded> {
  if (!msg.media_key || !msg.direct_path || !msg.media_type) {
    throw new Error(`Message ${msg.id} has no downloadable media.`);
  }
  await makeTmpDir();
  const { ext } = await whileThereIsRoom(target, room, (signal) =>
    download({
      path: target,
      logger,
      mediaKey: msg.media_key as string,
      directPath: msg.direct_path as string,
      mediaUrl: msg.media_url ?? null,
      mediaType: msg.media_type as MediaType,
      mimetype: msg.mimetype ?? null,
      chatJid: msg.chat_jid,
      messageId: msg.id,
      fromMe: Boolean(msg.is_from_me),
      askPhone,
      ...(signal ? { signal } : {}),
    }),
  );
  const { size } = await stat(target);
  if (msg.file_sha256) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(target)) hash.update(chunk);
    if (hash.digest("base64") !== msg.file_sha256) {
      throw new Error(`Media of message ${msg.id} does not match its hash (${size} bytes).`);
    }
  }
  return { ext, size };
}

/** A failure is forgotten, so that a later caller tries the store again. */
async function storeFile(
  msg: FetchableMedia,
  shared: Shared,
  { ext }: Downloaded,
): Promise<{ key: string; url: string }> {
  try {
    const stored = await putMedia({
      chatJid: msg.chat_jid,
      messageId: msg.id,
      ext,
      mimetype: msg.mimetype ?? "application/octet-stream",
      path: shared.path,
    });
    updateMessageMediaObjectKey(msg.id, msg.chat_jid, stored.key);
    return stored;
  } catch (err) {
    shared.stored = undefined;
    throw err;
  }
}
