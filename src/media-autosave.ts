/**
 * Saves the media of every message as it arrives, so a voice note is still there weeks later.
 *
 * WhatsApp keeps a voice note about two weeks and a photo about a month. After that only the
 * phone has the file, and the copy it uploads again usually cannot be decrypted, so the time to
 * save is on arrival. The phone is never asked from here.
 *
 * Two lanes, each one file at a time, newest first: files over 16 MiB in one, the others beside
 * them, so a large file never delays a small one. A live message goes before the backlog, which is
 * whatever arrived while the server was down, came in a history sync, or predates this feature.
 *
 * A file is downloaded only when the disk keeps 5 GiB free with it on it. Its space is reserved
 * while it downloads; one that does not fit waits, without using a try.
 */

import type { Logger } from "pino";
import {
  type Lane,
  mediaTooBigForDisk,
  nextMediaToSave,
  type PendingMedia,
  recordMediaSaveTry,
} from "./db/media-queue.ts";
import { readEnumValue, readNonNegativeNumber } from "./env-config.ts";
import { subscribeInbound } from "./inbound-bus.ts";
import { fetchMedia, type MediaDownloader, NoRoomError } from "./media-fetch.ts";
import { largestThatFits, MIN_FREE_BYTES } from "./media-size.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const MIB = 1024 * 1024;

/** Nothing older than this is still on WhatsApp's servers. */
const MAX_AGE_MS = 31 * DAY;
/** Wait after the 1st, 2nd… failed try. One more failure than there are waits, and it is given up. */
const RETRY_AFTER_MS = [MINUTE, 5 * MINUTE, 30 * MINUTE, 120 * MINUTE, 720 * MINUTE];
/** WhatsApp's file server: link expired, never there, removed. */
const GONE_STATUS = new Set([403, 404, 410]);
const LIVE_MS = 10 * MINUTE;
const TICK_MS = 30_000;

export interface MediaAutosaveSettings {
  enabled: boolean;
  /** Infinity unless the owner set a limit. */
  maxBytes: number;
}

/** On whenever there is a media store. Only a recognised "off" turns it off, never a typo. */
export function readMediaAutosaveEnv(
  env: Record<string, string | undefined>,
): MediaAutosaveSettings {
  const wanted = readEnumValue(
    env.MEDIA_AUTOSAVE,
    ["on", "off", "false", "0", "no"] as const,
    "on",
  );
  return {
    enabled: env.S3_ENABLED === "true" && wanted === "on",
    maxBytes:
      (readNonNegativeNumber(env.MEDIA_AUTOSAVE_MAX_MB, 0) || Number.POSITIVE_INFINITY) * MIB,
  };
}

export interface MediaAutosaveDeps {
  download: MediaDownloader;
  logger: Logger;
  maxBytes: number;
  isConnected: () => boolean;
  /** Free space on the disk that holds the store. */
  freeBytes: () => Promise<number>;
  now?: () => Date;
  /** Pause after each backlog file, so an old pile does not arrive as a burst of downloads. */
  backlogPauseMs?: number;
}

export interface MediaAutosave {
  start(): void;
  stop(): void;
  /** Save everything that is due now. A call while one is running joins it. */
  drain(): Promise<void>;
  /** The largest file the disk took at the last look; Infinity before the first. */
  largestThatFits(): number;
}

export function createMediaAutosave(deps: MediaAutosaveDeps): MediaAutosave {
  const { logger, isConnected, now = () => new Date(), backlogPauseMs = 2000 } = deps;
  const running: Partial<Record<Lane, Promise<void>>> = {};
  const endPause: Partial<Record<Lane, () => void>> = {};
  let stopped = false;
  /** Set when the store fails; the next wake-up clears it. */
  let halted = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  let diskWarned = false;
  let lastFree = Number.POSITIVE_INFINITY;
  /** Disk space the downloads in progress will take. */
  let reserved = 0;
  /** Messages already reported as waiting for disk space. */
  const reported = new Set<string>();

  const readDisk = async (): Promise<number> => {
    lastFree = await deps.freeBytes();
    const low = lastFree < MIN_FREE_BYTES;
    if (low && !diskWarned) logger.error("Media is not being saved: less than 5 GiB of disk free");
    diskWarned = low;
    return lastFree;
  };

  const reportWaiting = (msgId: string): void => {
    if (reported.has(msgId)) return;
    reported.add(msgId);
    logger.warn({ msgId }, "Media not saved yet: it waits for disk space");
  };

  /**
   * The next file of a lane that fits, its space reserved. `aborted` are the ones that ran out of
   * room in this run, which wait for the next check.
   */
  const take = async (lane: Lane, aborted: string[]): Promise<PendingMedia | null> => {
    const free = await readDisk();
    // No await from here to the reservation, or both lanes could count the same space.
    const fits = largestThatFits(free, reserved);
    const due = {
      now: now(),
      since: new Date(now().getTime() - MAX_AGE_MS),
      maxBytes: deps.maxBytes,
      lane,
    };
    // A full disk has been reported above, once for all of them.
    if (!diskWarned) {
      for (const id of mediaTooBigForDisk({ ...due, fits: largestThatFits(free) })) {
        reportWaiting(id);
      }
    }
    const item = nextMediaToSave({ ...due, fits, except: aborted });
    if (item) reserved += 2 * item.size;
    return item;
  };

  const failed = ({ message, attempts }: PendingMedia, err: unknown): void => {
    const tried = attempts + 1;
    const status = (err as { output?: { statusCode?: number } })?.output?.statusCode;
    const wait = RETRY_AFTER_MS[attempts];
    if (status !== undefined && GONE_STATUS.has(status)) {
      recordMediaSaveTry(message, { attempts: tried, ended: "gone" });
    } else if (wait === undefined) {
      recordMediaSaveTry(message, { attempts: tried, ended: "failed" });
    } else {
      recordMediaSaveTry(message, { attempts: tried, nextAt: new Date(now().getTime() + wait) });
    }
    logger.warn({ msgId: message.id, status, tried, err }, "Media not saved");
  };

  const saveOne = async (item: PendingMedia, aborted: string[]): Promise<void> => {
    let storeError: unknown;
    try {
      ({ storeError } = await fetchMedia(item.message, {
        download: deps.download,
        logger,
        store: true,
        askPhone: false,
        room: async () => (await readDisk()) >= MIN_FREE_BYTES,
      }));
      if (storeError) throw storeError;
    } catch (err) {
      if (!isConnected()) return;
      if (err instanceof NoRoomError) {
        aborted.push(item.message.id);
        reportWaiting(item.message.id);
        return;
      }
      failed(item, err);
      // A store that is down fails for every file: do not download the whole backlog to find out.
      if (storeError) halted = true;
    } finally {
      reserved -= 2 * item.size;
    }
  };

  const pause = (lane: Lane): Promise<void> =>
    new Promise((resolve) => {
      const t = setTimeout(resolve, backlogPauseMs);
      endPause[lane] = () => {
        clearTimeout(t);
        resolve();
      };
    });

  const run = async (lane: Lane): Promise<void> => {
    const aborted: string[] = [];
    while (!stopped && !halted && isConnected()) {
      const item = await take(lane, aborted);
      if (!item) return;
      await saveOne(item, aborted);
      if (halted || !isConnected()) return;
      const isLive = now().getTime() - item.message.timestamp.getTime() < LIVE_MS;
      if (!isLive && backlogPauseMs > 0) await pause(lane);
    }
  };

  const drainLane = (lane: Lane): Promise<void> => {
    running[lane] ??= run(lane)
      .catch((err) => logger.error({ err }, "Saving media stopped; it resumes at the next check"))
      .finally(() => {
        delete running[lane];
      });
    return running[lane];
  };
  const drain = async (): Promise<void> => {
    halted = false;
    await Promise.all([drainLane("small"), drainLane("large")]);
  };
  const endPauses = (): void => {
    endPause.small?.();
    endPause.large?.();
  };
  const wake = (): void => {
    endPauses();
    void drain();
  };

  return {
    drain,
    largestThatFits: () => largestThatFits(lastFree),
    start() {
      unsubscribe = subscribeInbound(wake);
      // Finds what the live event does not announce: history, retries, a connection that came back.
      timer = setInterval(() => void drain(), TICK_MS);
      timer.unref();
    },
    stop() {
      stopped = true;
      unsubscribe?.();
      clearInterval(timer);
      endPauses();
    },
  };
}
