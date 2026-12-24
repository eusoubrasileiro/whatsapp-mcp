/**
 * Loop guard for the talk-to-yourself pattern.
 *
 * When a subscription has `include_from_me`, we forward the user's own messages
 * (so the agent sees what you type in a self-chat). But the agent's *replies* — sent
 * through this MCP — are also `is_from_me` and echo back via messages.upsert. If
 * we forwarded those, the agent would react to its own reply forever. So every
 * message this MCP sends is recorded here, and dispatch skips any upsert whose
 * id we recognise as our own send.
 *
 * Bounded ring (no timers): once an id has echoed back through onMessageUpsert
 * it's never needed again, and the cap keeps memory flat under load.
 *
 * The ring is also kept in a file under the data dir. `get_new_messages` reads
 * from the database with a cursor the agent holds across a restart, so without
 * the file every reply sent before the restart would come back as new.
 */

import fs from "node:fs";
import type { Logger } from "pino";

const MAX_TRACKED = 1000;
const sent = new Set<string>();
const order: string[] = [];

/** One id per line, appended on each send and rewritten once it doubles the cap. */
let file: { path: string; logger: Logger; lines: number } | undefined;

/** Load the ids saved before a restart and keep saving new ones to `path`. */
export function useSentTrackerFile(path: string, logger: Logger): void {
  let ids: string[] = [];
  try {
    ids = fs.readFileSync(path, "utf8").split("\n").filter(Boolean);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      logger.warn({ err, file: path }, "Sent-message list unreadable — starting empty");
    }
  }
  file = undefined;
  for (const id of ids.slice(-MAX_TRACKED)) markSentByUs(id);
  file = { path, logger, lines: ids.length };
}

function persist(id: string): void {
  if (!file) return;
  try {
    if (file.lines >= MAX_TRACKED * 2) {
      fs.writeFileSync(`${file.path}.tmp`, `${order.join("\n")}\n`);
      fs.renameSync(`${file.path}.tmp`, file.path);
      file.lines = order.length;
    } else {
      fs.appendFileSync(file.path, `${id}\n`);
      file.lines += 1;
    }
  } catch (err) {
    file.logger.warn({ err, file: file.path }, "Could not save the sent-message list");
  }
}

/** Record a message id this MCP just sent, so its echo is never forwarded. */
export function markSentByUs(id: string | null | undefined): void {
  if (!id) return;
  if (sent.has(id)) return;
  sent.add(id);
  order.push(id);
  if (order.length > MAX_TRACKED) {
    const evicted = order.shift();
    if (evicted !== undefined) sent.delete(evicted);
  }
  persist(id);
}

/** True if `id` was sent by this MCP (i.e. an agent reply echoing back). */
export function wasSentByUs(id: string | null | undefined): boolean {
  return id ? sent.has(id) : false;
}

/** Test helper: clear the tracker and detach its file. */
export function resetSentTracker(): void {
  sent.clear();
  order.length = 0;
  file = undefined;
}
