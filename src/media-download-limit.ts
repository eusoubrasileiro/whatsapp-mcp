/**
 * Ceiling on how large a WhatsApp media file `download_media` will pull into memory.
 *
 * WhatsApp documents and videos can be up to 2 GB, and the download path holds the whole
 * file in one Buffer (twice while it is uploaded to the media store), so one large file
 * can take the container down. Files above this ceiling are refused before any bytes move.
 */

const MIB = 1024 * 1024;
export const DEFAULT_MEDIA_DOWNLOAD_MAX_BYTES = 100 * MIB;
const MAX_MIB = 2048;

/** Reads `MEDIA_DOWNLOAD_MAX_MB` (whole MiB, 1 to 2048); anything else gives the default. */
export function readMediaDownloadMaxBytes(raw: string | undefined): number {
  const text = raw?.trim() ?? "";
  if (!/^\d+$/.test(text)) return DEFAULT_MEDIA_DOWNLOAD_MAX_BYTES;
  const mib = Number(text);
  if (mib < 1 || mib > MAX_MIB) return DEFAULT_MEDIA_DOWNLOAD_MAX_BYTES;
  return mib * MIB;
}

/**
 * Throws when the message's recorded size is above `maxBytes`. A missing or zero size
 * (older rows, some stickers) is let through: the size is only known after download.
 */
export function assertMediaDownloadSize(
  messageId: string,
  fileLength: number | null | undefined,
  maxBytes: number,
): void {
  if (!fileLength || fileLength <= maxBytes) return;
  const sizeMib = (fileLength / MIB).toFixed(1);
  const maxMib = Math.round(maxBytes / MIB);
  throw new Error(
    `Media for message ${messageId} is ${sizeMib} MiB, above the ${maxMib} MiB download limit ` +
      "(MEDIA_DOWNLOAD_MAX_MB). It was not downloaded.",
  );
}
