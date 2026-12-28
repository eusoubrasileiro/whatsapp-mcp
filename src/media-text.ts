/**
 * What a voice note says and what an image shows, worked out once and kept with the message.
 *
 * Both cost a paid model call, and several readers want the same one (`download_media`, webhooks,
 * `follow_chat`), so they all come through here.
 */

import type { Logger } from "pino";
import { getDb, getMessageById } from "./database.ts";
import { type MediaText, saveMediaText } from "./db/media-text-store.ts";
import { describeImage } from "./describe/vision.ts";
import { toFlacMono16k } from "./transcribe/preprocess.ts";
import { NoSpeechError, transcribeAudio } from "./transcribe/whisper.ts";

interface Target {
  id: string;
  chat_jid: string;
}

const inFlight = new Map<string, Promise<MediaText>>();

/** The text already kept for this message, if any. An empty one is a voice note without speech. */
function knownMediaText(target: Target): MediaText | null {
  return getMessageById(target.id, target.chat_jid)?.media_text ?? null;
}

export interface TranscribeOnceOptions {
  timeoutMs?: number;
  /**
   * Called only when this call is the one that paid, in the same transaction that keeps the text.
   */
  record?: (made: MediaText) => void;
}

/** The length of a FLAC, read from its STREAMINFO header. */
function flacSeconds(flac: Buffer): number | undefined {
  if (flac.length < 26 || flac.toString("latin1", 0, 4) !== "fLaC") return undefined;
  const rate = flac.readUIntBE(18, 3) >> 4;
  const samples = (flac.readUInt8(21) & 0x0f) * 2 ** 32 + flac.readUInt32BE(22);
  return rate && samples ? samples / rate : undefined;
}

/** Throws {@link NoSpeechError} for a silent voice note, also when that is already known. */
export async function transcribeOnce(
  target: Target,
  bytes: () => Promise<Buffer>,
  logger: Logger,
  { timeoutMs, record }: TranscribeOnceOptions = {},
): Promise<MediaText> {
  const make = async (): Promise<MediaText> => {
    const buffer = await toFlacMono16k(await bytes());
    const filename = `${target.id}.flac`;
    try {
      const made = await transcribeAudio({ buffer, filename, logger, timeoutMs });
      return { ...made, duration_s: made.duration_s || flacSeconds(buffer) };
    } catch (err) {
      if (!(err instanceof NoSpeechError)) throw err;
      return { text: "", model: err.model, duration_s: err.duration_s || flacSeconds(buffer) };
    }
  };
  const result = await once(target, logger, make, record);
  if (!result.text) throw new NoSpeechError(result.model);
  return result;
}

export function describeOnce(
  target: Target,
  image: { bytes: () => Promise<Buffer>; mimetype: string },
  logger: Logger,
): Promise<MediaText> {
  return once(target, logger, async () =>
    describeImage({ buffer: await image.bytes(), mimetype: image.mimetype, logger }),
  );
}

function once(
  target: Target,
  logger: Logger,
  make: () => Promise<MediaText>,
  record?: (made: MediaText) => void,
): Promise<MediaText> {
  const id = JSON.stringify([target.chat_jid, target.id]);
  const running = inFlight.get(id);
  if (running) return running;
  const run = (async () => {
    const known = knownMediaText(target);
    if (known) return known;
    const { text, model, duration_s } = await make();
    const made = { text, model, duration_s };
    try {
      getDb().transaction(() => {
        saveMediaText(target, made);
        record?.(made);
      });
    } catch (err) {
      // Already paid for: the reader gets it even if it could not be kept. Only the error's
      // code is logged, because a database error can quote the text.
      const { code, name } = err as { code?: string; name?: string };
      logger.error({ code, name, msgId: target.id }, "Media text made but not kept");
      record?.(made);
    }
    return made;
  })().finally(() => inFlight.delete(id));
  inFlight.set(id, run);
  return run;
}
