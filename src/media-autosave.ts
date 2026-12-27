/**
 * Saves the media of every message as it arrives, so a voice note is still there weeks later.
 *
 * WhatsApp keeps a voice note about two weeks and a photo about a month. After that only the
 * phone has the file, and the copy it uploads again usually cannot be decrypted, so the time to
 * save is on arrival. The phone is never asked from here.
 *
 * One file at a time, newest first: a live message goes before the backlog. The backlog is
 * whatever arrived while the server was down, came in a history sync, or predates this feature.
 */

import type { Logger } from "pino";
import { nextMediaToSave, type PendingMedia, recordMediaSaveTry } from "./db/media-queue.ts";
import { readEnumValue, readNonNegativeNumber } from "./env-config.ts";
import { subscribeInbound } from "./inbound-bus.ts";
import { fetchMedia, type MediaDownloader } from "./media-fetch.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const MIB = 1024 * 1024;

/** Nothing older than this is still on WhatsApp's servers. */
const MAX_AGE_MS = 31 * DAY;
/** Wait after the 1st, 2nd… failed try. One more failure than there are waits, and it is given up. */
const RETRY_AFTER_MS = [MINUTE, 5 * MINUTE, 30 * MINUTE, 120 * MINUTE, 720 * MINUTE];
/** WhatsApp's file server: link expired, never there, removed. */
const GONE_STATUS = new Set([403, 404, 410]);
const MIN_FREE_BYTES = 5 * 1024 * MIB;
/** What the store takes inside its default memory ceiling; a larger file can get it killed. */
const DEFAULT_MAX_MIB = 16;
const LIVE_MS = 10 * MINUTE;
const TICK_MS = 30_000;

export interface MediaAutosaveSettings {
  enabled: boolean;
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
      (readNonNegativeNumber(env.MEDIA_AUTOSAVE_MAX_MB, DEFAULT_MAX_MIB) || DEFAULT_MAX_MIB) * MIB,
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
}

export function createMediaAutosave(deps: MediaAutosaveDeps): MediaAutosave {
  const { logger, isConnected, now = () => new Date(), backlogPauseMs = 2000 } = deps;
  let running: Promise<void> | null = null;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  let endPause: (() => void) | undefined;
  let diskWarned = false;

  const next = (): PendingMedia | null =>
    nextMediaToSave({
      now: now(),
      since: new Date(now().getTime() - MAX_AGE_MS),
      maxBytes: deps.maxBytes,
    });

  const diskHasRoom = async (): Promise<boolean> => {
    const low = (await deps.freeBytes()) < MIN_FREE_BYTES;
    if (low && !diskWarned) logger.error("Media is not being saved: less than 5 GiB of disk free");
    diskWarned = low;
    return !low;
  };

  /** Returns false when saving should stop until the next wake-up. */
  const saveOne = async ({ message, attempts }: PendingMedia): Promise<boolean> => {
    let storeError: unknown;
    try {
      ({ storeError } = await fetchMedia(message, {
        download: deps.download,
        logger,
        store: true,
        askPhone: false,
        verify: true,
      }));
      if (storeError) throw storeError;
      return true;
    } catch (err) {
      if (!isConnected()) return false;
      const tried = attempts + 1;
      const status = (err as { output?: { statusCode?: number } })?.output?.statusCode;
      const wait = RETRY_AFTER_MS[attempts];
      if (status !== undefined && GONE_STATUS.has(status)) {
        recordMediaSaveTry(message, { attempts: tried, ended: "gone" });
      } else if (wait === undefined) {
        recordMediaSaveTry(message, { attempts: tried, ended: "failed" });
      } else {
        recordMediaSaveTry(message, {
          attempts: tried,
          nextAt: new Date(now().getTime() + wait),
        });
      }
      logger.warn({ msgId: message.id, status, tried, err }, "Media not saved");
      // A store that is down fails for every file: do not download the whole backlog to find out.
      return !storeError;
    }
  };

  const pause = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      endPause = () => {
        clearTimeout(t);
        resolve();
      };
    });

  const run = async (): Promise<void> => {
    while (!stopped && isConnected()) {
      const item = next();
      if (!item || !(await diskHasRoom()) || !(await saveOne(item))) return;
      const isLive = now().getTime() - item.message.timestamp.getTime() < LIVE_MS;
      if (!isLive && backlogPauseMs > 0) await pause(backlogPauseMs);
    }
  };

  const drain = (): Promise<void> => {
    running ??= run()
      .catch((err) => logger.error({ err }, "Saving media stopped; it resumes at the next check"))
      .finally(() => {
        running = null;
      });
    return running;
  };
  const wake = (): void => {
    endPause?.();
    void drain();
  };

  return {
    drain,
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
      endPause?.();
    },
  };
}
