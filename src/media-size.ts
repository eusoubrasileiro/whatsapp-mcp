/** How sizes of media are counted when deciding what waits for what. */

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

/** A file over this is large: it downloads in a lane of its own. */
export const LARGE_FILE_BYTES = 16 * MIB;
/** Saving keeps at least this much of the disk free. */
export const MIN_FREE_BYTES = 5 * GIB;
/** What a file without a stated size is counted as: the most WhatsApp takes, or a small file. */
export const UNSTATED_LONG_BYTES = 2 * GIB;
export const UNSTATED_SHORT_BYTES = LARGE_FILE_BYTES;

/**
 * The largest file that is transcribed or described: both read the whole of it into memory, and
 * the server's container has no memory ceiling.
 */
const MEDIA_TEXT_MAX_BYTES = 100 * MIB;

export class TooLargeForTextError extends Error {
  constructor() {
    super("The file is over 100 MiB, too large to transcribe or describe. It is saved as it is.");
  }
}

export const fitsText = (bytes: number): boolean => bytes <= MEDIA_TEXT_MAX_BYTES;

/** Call before reading a file that is to be transcribed or described. */
export function assertTextSize(bytes: number): void {
  if (!fitsText(bytes)) throw new TooLargeForTextError();
}

/** The largest file that fits: it is on the disk twice, as the temporary copy and the stored one. */
export const largestThatFits = (freeBytes: number, reservedBytes = 0): number =>
  Math.floor((freeBytes - reservedBytes - MIN_FREE_BYTES) / 2);
