import fs from "node:fs";
import path from "node:path";

/**
 * Replaces `file` with `data` so that after a crash or power cut it holds either the old
 * content or the new, never an empty or cut-off file. Write-then-rename alone is not enough:
 * without an fsync the rename can reach the disk before the data does. The new bytes are
 * synced before the rename, and the folder after it (best effort: some file systems refuse
 * to open a folder for that).
 */
export function writeFileAtomic(file: string, data: string, mode?: number): void {
  const temp = `${file}.tmp`;
  const fd = fs.openSync(temp, "w", mode);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (mode !== undefined) fs.chmodSync(temp, mode);
  fs.renameSync(temp, file);
  try {
    const dir = fs.openSync(path.dirname(file), "r");
    try {
      fs.fsyncSync(dir);
    } finally {
      fs.closeSync(dir);
    }
  } catch {
    // The rename stands; only its durability across a power cut is less certain.
  }
}
