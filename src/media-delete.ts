/**
 * Deletes the saved files of one chat, a batch per request. There is no job and no state: the
 * answer says what the chat still holds, and whoever asks repeats until nothing is left.
 */

import type { Logger } from "pino";
import { findListedChat } from "./db/media-chats.ts";
import { markMediaDeleted, mediaChatTotals, savedFilesOf } from "./db/media-delete.ts";
import { removeMedia } from "./storage.ts";

const BATCH = 100;
const AT_ONCE = 8;

export interface DeletionLimits {
  /** After this long, a request starts no new removal. */
  startForMs?: number;
  /** A request answers by then, whatever is still under way. */
  waitMs?: number;
}

type Totals = { files: number; bytes: number };
export type Deletion =
  | { status: 404 }
  | ({ status: 409 } & Totals)
  | ({ status: 200 | 502; deleted: number } & Totals);

/** One deletion at a time: a second request waits, then compares what it saw with what is left. */
export function createMediaDeleter(logger: Logger, storeOn: boolean, limits: DeletionLimits = {}) {
  const { startForMs = 5000, waitMs = 15_000 } = limits;
  let last: Promise<unknown> = Promise.resolve();

  const deleteBatch = async (
    matches: (address: string) => boolean,
    seen: Totals,
    deadline: number,
  ): Promise<Deletion> => {
    const address = findListedChat(matches);
    if (!address) return { status: 404 };
    const held = mediaChatTotals(address);
    if (!storeOn) return { status: 502, deleted: 0, ...held };
    if (held.files !== seen.files || held.bytes !== seen.bytes) return { status: 409, ...held };

    const rows = savedFilesOf(address, BATCH);
    const startUntil = Math.min(Date.now() + startForMs, deadline);
    let next = 0;
    let deleted = 0;
    let refused = false;
    let answered = false;
    const worker = async (): Promise<void> => {
      while (!refused && !answered && next < rows.length && Date.now() < startUntil) {
        const { id, key } = rows[next++] as (typeof rows)[number];
        try {
          await removeMedia(key, () => {
            markMediaDeleted(id, key);
            deleted++;
          });
        } catch (err) {
          refused = true;
          // Only the code: a message may hold the key.
          logger.warn({ code: (err as { code?: string }).code }, "a saved file was not deleted");
        }
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const atDeadline = new Promise<"late">((resolve) => {
      timer = setTimeout(resolve, Math.max(0, deadline - Date.now()), "late");
    });
    const removals = Promise.all(Array.from({ length: AT_ONCE }, worker));
    const ended = await Promise.race([removals, atDeadline]);
    clearTimeout(timer);
    answered = true;

    // A request whose turn came after its deadline started nothing.
    const outOfTime = ended === "late" || (next === 0 && rows.length > 0);
    const status = refused || outOfTime ? 502 : 200;
    const left = mediaChatTotals(address);
    logger.info({ status, deleted, left: left.files }, "the hub deleted a chat's saved files");
    return { status, deleted, ...left };
  };

  return (matches: (address: string) => boolean, seen: Totals): Promise<Deletion> => {
    const deadline = Date.now() + waitMs;
    const run = last.then(() => deleteBatch(matches, seen, deadline));
    last = run.catch(() => {});
    return run;
  };
}
