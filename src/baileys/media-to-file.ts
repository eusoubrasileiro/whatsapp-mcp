import { createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { type FileHandle, open, rename, rm } from "node:fs/promises";
import { getMediaKeys } from "@whiskeysockets/baileys";
import type { Logger } from "pino";
import { storedMessage } from "./media.ts";
import {
  locateMedia,
  MAC_LENGTH,
  requestMedia,
  signatureError,
  tooBigError,
} from "./media-download.ts";
import type { DownloadMediaParams, DownloadMediaToFileOptions, WhatsAppSocket } from "./types.ts";

/** Longest wait for the next byte from WhatsApp, or for the phone's answer. */
const IDLE_TIMEOUT_MS = 60_000;

/** Time limit for the whole call. */
const TOTAL_TIMEOUT_MS = 2 * 60 * 60_000;

/** Largest ciphertext accepted, so a sender cannot fill the disk. WhatsApp's own limit is 2 GB. */
const MAX_FILE_BYTES = 2.5 * 1024 ** 3;

/** The statuses that say the link expired or the file is gone: what the phone can repair. */
const GONE = new Set([403, 404, 410]);

const timedOut = () => new Error("Media download timed out");

/**
 * Download and decrypt media to a file, in pieces, so memory stays flat whatever the size.
 *
 * `options.path` holds the whole file when this resolves; when it rejects, nothing is left there
 * that was not there before, nor beside it.
 *
 * Only when WhatsApp answers 403, 404 or 410 is the phone asked (once) to upload the file again.
 * Every other failure rejects at once, and the caller decides when to try again.
 *
 * @throws an error with `output.statusCode` when WhatsApp's file server refuses the file, or the
 * signal's reason after an abort.
 */
export async function downloadMediaToFile(
  socket: WhatsAppSocket,
  params: DownloadMediaParams,
  logger: Logger,
  options: DownloadMediaToFileOptions,
): Promise<{ bytes: number }> {
  const { path, askPhone = true, signal } = options;
  const message = storedMessage(params);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(timedOut()), TOTAL_TIMEOUT_MS);
  const whole = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;

  try {
    whole.throwIfAborted();
    try {
      return await saveMedia(message, path, whole);
    } catch (error) {
      const status = (error as { output?: { statusCode?: number } }).output?.statusCode;
      if (!askPhone || whole.aborted || !GONE.has(status as number)) throw error;
      logger.info(
        { messageId: params.messageId, err: error },
        "Download failed, requesting fresh URL and retrying",
      );
      const refreshed = await withinIdleLimit(socket.updateMediaMessage(message as any), whole);
      return await saveMedia(refreshed as any, path, whole);
    }
  } finally {
    clearTimeout(timer);
  }
}

/** One attempt: the file is written beside `path` and renamed to it only once it passed. */
async function saveMedia(
  message: Parameters<typeof locateMedia>[0],
  path: string,
  whole: AbortSignal,
): Promise<{ bytes: number }> {
  const { from, mediaKey, type } = locateMedia(message);
  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, type);
  const partial = `${path}.${randomBytes(6).toString("hex")}.partial`;
  // Aborted on the way out, which ends the request whatever state it is in.
  const request = new AbortController();
  let file: FileHandle | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  try {
    // "manual" hands back a redirect unfollowed, so that its status reaches the caller.
    const response = await withinIdleLimit(requestMedia(from, request.signal, "manual"), whole);
    reader = response.body?.getReader();
    if (Number(response.headers.get("content-length")) > MAX_FILE_BYTES) throw tooBigError();
    file = await open(partial, "wx", 0o600);

    const mac = createHmac("sha256", macKey as Uint8Array).update(iv);
    const aes = createDecipheriv("aes-256-cbc", cipherKey, iv);
    // The bytes read last may be the signature, so they are held back from the decryptor.
    let tail: Uint8Array = new Uint8Array(0);
    let received = 0;
    let bytes = 0;
    const save = async (plain: Buffer) => {
      if (plain.length) await file?.writeFile(plain);
      bytes += plain.length;
      whole.throwIfAborted();
    };

    // The next piece is asked for only after the last one is on disk.
    while (reader) {
      const { done, value } = await withinIdleLimit(reader.read(), whole);
      if (done) break;
      received += value.length;
      if (received > MAX_FILE_BYTES) throw tooBigError();
      const data = Buffer.concat([tail, value]);
      const body = data.subarray(0, -MAC_LENGTH);
      tail = data.subarray(-MAC_LENGTH);
      mac.update(body);
      await save(aes.update(body));
    }

    if (
      received <= MAC_LENGTH ||
      !timingSafeEqual(mac.digest().subarray(0, MAC_LENGTH), tail as Buffer)
    ) {
      throw signatureError();
    }
    await save(aes.final());
    await file.close();
    whole.throwIfAborted();
    await rename(partial, path);
    return { bytes };
  } catch (error) {
    await file?.close().catch(() => {});
    if (file) await rm(partial, { force: true }).catch(() => {});
    whole.throwIfAborted();
    throw error;
  } finally {
    reader?.cancel().catch(() => {});
    request.abort();
  }
}

/** `work`, unless it takes longer than {@link IDLE_TIMEOUT_MS} or `signal` aborts first. */
async function withinIdleLimit<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort = () => {};
  const limit = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort);
    timer = setTimeout(() => reject(timedOut()), IDLE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}
