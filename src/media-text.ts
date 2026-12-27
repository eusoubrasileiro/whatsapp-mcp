/**
 * What a voice note says and what an image shows, worked out once and kept with the message.
 *
 * Both cost a paid model call, and several readers want the same one (`download_media`, webhooks,
 * `follow_chat`), so they all come through here.
 */

import type { Logger } from "pino";
import { getMessageById } from "./database.ts";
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

/** Throws {@link NoSpeechError} for a silent voice note, also when that is already known. */
export async function transcribeOnce(
  target: Target,
  bytes: () => Promise<Buffer>,
  logger: Logger,
): Promise<MediaText> {
  const result = await once(target, logger, async () => {
    const buffer = await toFlacMono16k(await bytes());
    try {
      return await transcribeAudio({ buffer, filename: `${target.id}.flac`, logger });
    } catch (err) {
      if (err instanceof NoSpeechError) return { text: "", model: err.model };
      throw err;
    }
  });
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

function once(target: Target, logger: Logger, make: () => Promise<MediaText>): Promise<MediaText> {
  const id = JSON.stringify([target.chat_jid, target.id]);
  const running = inFlight.get(id);
  if (running) return running;
  const run = (async () => {
    const known = knownMediaText(target);
    if (known) return known;
    const { text, model, duration_s } = await make();
    const made = { text, model, duration_s };
    try {
      saveMediaText(target, made);
    } catch (err) {
      // Already paid for: the reader gets it even if it could not be kept.
      logger.error({ err, msgId: target.id }, "Media text made but not kept");
    }
    return made;
  })().finally(() => inFlight.delete(id));
  inFlight.set(id, run);
  return run;
}
