import fs from "node:fs";
import type { Logger } from "pino";

/**
 * Where the send pacer keeps its rolling-hour history, so a restart does not
 * hand the account a fresh hourly allowance.
 *
 * A plain JSON file under the data dir, like the watchdog state: the pacer is
 * operational plumbing, and the data layer is a critical path.
 */
export type SendHistoryStore = {
  /** Never throws: anything unreadable reads as an empty history. */
  load: () => number[];
  /** Never throws: a failed write is logged and the send goes ahead. */
  save: (history: number[]) => void;
};

export function createFileSendHistoryStore(file: string, logger: Logger): SendHistoryStore {
  return {
    load() {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { sends?: unknown };
        if (!Array.isArray(parsed.sends)) return [];
        return parsed.sends.filter((ts): ts is number => Number.isFinite(ts));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          logger.warn({ err, file }, "Send history file unreadable — starting with no history");
        }
        return [];
      }
    },

    save(history) {
      const tmp = `${file}.tmp`;
      try {
        fs.writeFileSync(tmp, JSON.stringify({ sends: history }));
        fs.renameSync(tmp, file);
      } catch (err) {
        logger.warn(
          { err, file },
          "Could not save send history — the hourly cap resets on restart",
        );
      }
    },
  };
}
