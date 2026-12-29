import { createDecipheriv, createHmac, timingSafeEqual } from "node:crypto";
import {
  getMediaKeys,
  getUrlFromDirectPath,
  normalizeMessageContent,
  type WAMessageContent,
} from "@whiskeysockets/baileys";

/** WhatsApp ends a media file with the first 10 bytes of HMAC-SHA256(macKey, iv + ciphertext). */
export const MAC_LENGTH = 10;

/** Time limit for the whole download, so a stalled connection cannot hold the caller forever. */
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

/** Largest file accepted, so a sender cannot fill the memory of the process. */
const MAX_MEDIA_BYTES = 512 * 1024 * 1024;

/** The content types that are media, with the name each has in WhatsApp's key derivation. */
const MEDIA_CONTENT = [
  ["imageMessage", "image"],
  ["videoMessage", "video"],
  ["ptvMessage", "ptv"],
  ["audioMessage", "audio"],
  ["documentMessage", "document"],
  ["stickerMessage", "sticker"],
] as const;

interface MediaContent {
  mediaKey: Uint8Array;
  directPath?: string | null;
  url?: string | null;
}

/**
 * Download and decrypt the media of a message.
 *
 * Used instead of Baileys' `downloadMediaMessage`, which pipes the response without listening for
 * its errors: when WhatsApp drops the connection halfway, that error is thrown outside any promise
 * and ends the process. It also does not check the file's signature, so a cut file could pass.
 *
 * The file is fetched over https from WhatsApp's hosts only, up to {@link MAX_MEDIA_BYTES}.
 *
 * @throws an error with `output.statusCode` when WhatsApp's file server refuses the file.
 */
export async function downloadMessageMedia(message: MediaMessage): Promise<Buffer> {
  const { from, mediaKey, type } = locateMedia(message);
  const file = await fetchFile(from);

  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, type);
  const body = file.subarray(0, -MAC_LENGTH);
  const mac = createHmac("sha256", macKey as Uint8Array)
    .update(iv)
    .update(body)
    .digest();
  if (
    file.length <= MAC_LENGTH ||
    !timingSafeEqual(mac.subarray(0, MAC_LENGTH), file.subarray(-MAC_LENGTH))
  ) {
    throw signatureError();
  }
  const aes = createDecipheriv("aes-256-cbc", cipherKey, iv);
  return Buffer.concat([aes.update(body), aes.final()]);
}

type MediaMessage = { message?: Record<string, unknown> | null };

export const signatureError = () =>
  new Error("Media file does not match its signature (cut short, or another key)");

export const tooBigError = () => new Error("Media file is over the size limit");

/** Where the media of a message is, checked to be WhatsApp's, and what its keys derive from. */
export function locateMedia(message: MediaMessage) {
  const inner = normalizeMessageContent(message.message as WAMessageContent | null | undefined);
  const [name, type] = MEDIA_CONTENT.find(([key]) => inner?.[key]) ?? [];
  const { mediaKey, directPath, url } = ((name && inner?.[name]) || {}) as MediaContent;
  if (!type || !mediaKey || !(directPath || url)) {
    throw new Error("Message has no downloadable media");
  }

  return { from: mediaAddress(directPath, url), mediaKey, type };
}

const isWhatsAppHost = (host: string) => host === "whatsapp.net" || host.endsWith(".whatsapp.net");

/**
 * Where to fetch the file from. Both fields are written by the sender, so neither is trusted: a
 * direct path must be a path, and the host must be one of WhatsApp's.
 */
function mediaAddress(directPath?: string | null, url?: string | null): string {
  const given = url && URL.canParse(url) ? new URL(url) : undefined;
  if (directPath && /^\/(?!\/)/.test(directPath)) {
    const host = given && isWhatsAppHost(given.hostname) ? given.hostname : undefined;
    return getUrlFromDirectPath(directPath, host);
  }
  if (given?.protocol === "https:" && isWhatsAppHost(given.hostname)) return given.href;
  throw new Error("Media address is not an https address of WhatsApp");
}

/** The whole body of the file, or a rejection; never a part of it. */
async function fetchFile(from: string): Promise<Buffer> {
  const abort = new AbortController();
  const timer = setTimeout(
    () => abort.abort(new Error("Media download timed out")),
    DOWNLOAD_TIMEOUT_MS,
  );
  try {
    return await readBody(await requestMedia(from, abort.signal, "error"));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The response that carries the file, its body unread. A redirect is never followed.
 *
 * @throws an error with `output.statusCode` when the status is not 2xx.
 */
export async function requestMedia(
  from: string,
  signal: AbortSignal,
  redirect: "error" | "manual",
): Promise<Response> {
  const response = await fetch(from, {
    headers: { Origin: "https://web.whatsapp.com" },
    signal,
    redirect,
  });
  if (!response.ok) {
    await response.body?.cancel();
    // Same shape as the errors of Baileys, so callers read the status in one place.
    throw Object.assign(new Error(`WhatsApp refused the media file: HTTP ${response.status}`), {
      output: { statusCode: response.status },
    });
  }
  return response;
}

/** Reads the body, giving up as soon as it is known to pass {@link MAX_MEDIA_BYTES}. */
async function readBody(response: Response): Promise<Buffer> {
  if (Number(response.headers.get("content-length")) > MAX_MEDIA_BYTES) {
    await response.body?.cancel();
    throw tooBigError();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Leaving the loop by a throw cancels the body.
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > MAX_MEDIA_BYTES) throw tooBigError();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
