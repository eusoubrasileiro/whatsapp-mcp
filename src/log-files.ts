/**
 * The two log files in the data directory (`wa-logs.txt`, `mcp-logs.txt`) are rotated by size:
 * once a file passes `LOG_MAX_MB` it is renamed to `<name>.1` (replacing the previous one) and
 * a fresh file is opened. So each concern keeps at most two files on disk.
 */
import fs from "node:fs";

/** Default ceiling for one log file before it is rotated. */
export const DEFAULT_LOG_MAX_BYTES = 20 * 1024 * 1024;
/** How often a running process checks the size. */
export const LOG_CHECK_MS = 10 * 60_000;

/** `LOG_MAX_MB` in bytes: a whole number of MiB from 1 to 1024, otherwise the default. */
export function readLogMaxBytes(raw: string | undefined): number {
  const text = raw?.trim() ?? "";
  if (!/^\d{1,4}$/.test(text)) return DEFAULT_LOG_MAX_BYTES;
  const mb = Number(text);
  return mb >= 1 && mb <= 1024 ? mb * 1024 * 1024 : DEFAULT_LOG_MAX_BYTES;
}

/**
 * Renames `file` to `file.1` when it is at least `maxBytes` long. True when it did. A file
 * that is missing or cannot be renamed is left alone: logging must never stop the server.
 */
export function rotateIfLarge(file: string, maxBytes: number): boolean {
  try {
    if (fs.statSync(file).size < maxBytes) return false;
    fs.renameSync(file, `${file}.1`);
    return true;
  } catch {
    return false;
  }
}
