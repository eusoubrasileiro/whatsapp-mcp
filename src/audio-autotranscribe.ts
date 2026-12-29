/**
 * Gives every audio of a chat with a person its text as soon as it is saved, so search finds it.
 * Groups stay on request (`download_media`).
 *
 * One audio at a time, newest first, read from the media store and never from WhatsApp. Every call
 * costs money, so there is a monthly limit, a failing audio is given up after a few tries, and a
 * failure of the provider or of the store pauses everything without blaming any audio.
 */

import type { Logger } from "pino";
import { getMessageById } from "./database.ts";
import type { MediaText } from "./db/media-text-store.ts";
import {
  addTranscribedSeconds,
  MAX_TRIES,
  nextAudioToTranscribe,
  type PendingAudio,
  recordTranscribeTry,
  transcribedSeconds,
} from "./db/transcribe-queue.ts";
import { readEnumValue, readNonNegativeNumber } from "./env-config.ts";
import { TooLargeForTextError } from "./media-size.ts";
import { transcribeOnce } from "./media-text.ts";
import { getMediaBytes } from "./storage.ts";
import { FfmpegError } from "./transcribe/preprocess.ts";
import { audioKeySetting, NoSpeechError, TranscribeError } from "./transcribe/whisper.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const MAX_AGE_MS = 24 * HOUR;
/** Wait after the 1st and the 2nd failed try. The third is final. */
const RETRY_AFTER_MS = [10 * MINUTE, HOUR];
const FIRST_PAUSE_MS = 5 * MINUTE;
const MAX_PAUSE_MS = HOUR;
const STORE_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 120_000;
const TICK_MS = 30_000;
const DEFAULT_MAX_HOURS = 40;
/** The refusals that are about the audio itself; every other one is about the service. */
const BAD_AUDIO_STATUS = new Set([400, 415, 422]);
/** Roughly WhatsApp's Opus, for the case where nobody can say how long an audio is. */
const BYTES_PER_SECOND = 2000;

export interface AudioAutotranscribeSettings {
  enabled: boolean;
  maxHours: number;
}

function hasKey(env: Record<string, string | undefined>): boolean {
  try {
    return audioKeySetting(env).present;
  } catch {
    return false; // an unknown AUDIO_PROVIDER
  }
}

/** On with a media store and the provider's key. Only a recognised "off" turns it off. */
export function readAudioAutotranscribeEnv(
  env: Record<string, string | undefined>,
): AudioAutotranscribeSettings {
  const wanted = readEnumValue(
    env.AUDIO_AUTOTRANSCRIBE,
    ["on", "off", "false", "0", "no"] as const,
    "on",
  );
  return {
    enabled: env.S3_ENABLED === "true" && wanted === "on" && hasKey(env),
    maxHours: readNonNegativeNumber(env.AUDIO_AUTOTRANSCRIBE_MAX_HOURS, DEFAULT_MAX_HOURS),
  };
}

export interface AudioAutotranscribeDeps {
  logger: Logger;
  maxHours: number;
  now?: () => Date;
}

export interface AudioAutotranscribe {
  start(): void;
  stop(): void;
  /** Transcribe everything that is due now. A call while one is running joins it. */
  drain(): Promise<void>;
}

/** What one try says about the audio: it cannot be done, or it may work later. */
type Verdict = "final" | "try" | "pause";

class BadAudio extends Error {
  readonly verdict: Verdict;
  constructor(message: string, verdict: Verdict) {
    super(message);
    this.verdict = verdict;
  }
}

function judge(err: unknown): Verdict {
  if (err instanceof BadAudio) return err.verdict;
  if (err instanceof TooLargeForTextError) return "final";
  // No exit code: ffmpeg did not run at all, which says nothing about the audio.
  if (err instanceof FfmpegError) return err.code === undefined ? "pause" : "try";
  if (err instanceof TranscribeError) {
    if (err.status === 413) return "final";
    if (err.status !== undefined && BAD_AUDIO_STATUS.has(err.status)) return "try";
  }
  return "pause";
}

async function readFromStore(key: string): Promise<Buffer> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooSlow = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("The media store did not answer")), STORE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([getMediaBytes(key), tooSlow]);
  } catch (err) {
    const { code } = err as { code?: string };
    if (code !== "NoSuchKey" && code !== "NotFound") throw err;
    throw new BadAudio("The file is not in the media store", "try");
  } finally {
    clearTimeout(timer);
  }
}

export function createAudioAutotranscribe(deps: AudioAutotranscribeDeps): AudioAutotranscribe {
  const { logger, maxHours, now = () => new Date() } = deps;
  let running: Promise<void> | null = null;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pausedUntil = 0;
  let pauseMs = FIRST_PAUSE_MS;
  let keyRefused = false;
  let limitLoggedFor = "";

  const limitReached = (): boolean => {
    if (transcribedSeconds(now()) < maxHours * 3600) return false;
    const month = now().toISOString().slice(0, 7);
    if (limitLoggedFor !== month) {
      logger.warn({ maxHours, month }, "Monthly limit reached: audios are not transcribed");
      limitLoggedFor = month;
    }
    return true;
  };

  const pause = (err: unknown): void => {
    const { status, retryAfterMs } = err as { status?: number; retryAfterMs?: number };
    const wait = status === 402 ? MAX_PAUSE_MS : Math.min(retryAfterMs ?? pauseMs, MAX_PAUSE_MS);
    pausedUntil = now().getTime() + wait;
    pauseMs = Math.min(pauseMs * 2, MAX_PAUSE_MS);
    if (status !== 401 && status !== 403) {
      logger.warn({ err, waitMs: wait }, "Transcribing audios is paused");
    } else if (!keyRefused) {
      keyRefused = true;
      // The provider's answer is not logged: it may quote the key.
      logger.error(
        { status, setting: audioKeySetting().name },
        "The transcription key was refused: transcribing audios is paused",
      );
    }
  };

  const resume = (): void => {
    pausedUntil = 0;
    pauseMs = FIRST_PAUSE_MS;
    keyRefused = false;
  };

  const failed = ({ message, attempts }: PendingAudio, verdict: Verdict, err: unknown): void => {
    const tried = verdict === "final" ? MAX_TRIES : attempts + 1;
    const wait = tried < MAX_TRIES ? RETRY_AFTER_MS[attempts] : undefined;
    const nextAt = wait === undefined ? null : new Date(now().getTime() + wait);
    recordTranscribeTry(message, tried, nextAt);
    logger.warn({ msgId: message.id, tried, err }, "Audio not transcribed");
  };

  const transcribeOne = async (item: PendingAudio): Promise<void> => {
    const { message, objectKey } = item;
    let size = 0;
    const bytes = async (): Promise<Buffer> => {
      const file = await readFromStore(objectKey);
      size = file.length;
      if (size === 0) throw new BadAudio("The file is empty", "final");
      return file;
    };
    const record = (made: MediaText): void =>
      addTranscribedSeconds(
        now(),
        made.duration_s || Math.max(1, Math.ceil(size / BYTES_PER_SECOND)),
      );
    try {
      await transcribeOnce(message, bytes, logger, { timeoutMs: REQUEST_TIMEOUT_MS, record });
    } catch (err) {
      if (!(err instanceof NoSpeechError)) {
        if (stopped) return;
        const verdict = judge(err);
        if (verdict === "pause") pause(err);
        else failed(item, verdict, err);
        return;
      }
    }
    if (stopped) return;
    resume();
    // Paid for but not kept: it counts as a try, or it would be paid for without end.
    if (!getMessageById(message.id, message.chat_jid)?.media_text) {
      failed(item, "try", new Error("The text could not be saved"));
    }
  };

  const run = async (): Promise<void> => {
    while (!stopped && now().getTime() >= pausedUntil && !limitReached()) {
      const item = nextAudioToTranscribe({
        now: now(),
        since: new Date(now().getTime() - MAX_AGE_MS),
      });
      if (!item) return;
      await transcribeOne(item);
    }
  };

  const drain = (): Promise<void> => {
    running ??= run()
      .catch((err) => logger.error({ err }, "Transcribing stopped; it resumes at the next check"))
      .finally(() => {
        running = null;
      });
    return running;
  };

  return {
    drain,
    start() {
      // A check on a clock, not on arrival: an audio is ready only once it is in the store.
      timer = setInterval(() => void drain(), TICK_MS);
      timer.unref();
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
