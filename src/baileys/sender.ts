import { jidNormalizedUser } from "@whiskeysockets/baileys";
import type { Logger } from "pino";
import { classifySenderError } from "./sender-errors.ts";
import type { SendResult, WhatsAppSocket } from "./types.ts";

export async function sendTextMessage(
  socket: WhatsAppSocket,
  jid: string,
  text: string,
  logger: Logger,
): Promise<SendResult> {
  if (!socket.user) {
    return {
      success: false,
      error: "WhatsApp socket not connected",
      errorKind: "permanent",
    };
  }
  try {
    const normalizedJid = jidNormalizedUser(jid);
    const result = await socket.sendMessage(normalizedJid, { text });
    return { success: true, messageId: result?.key.id ?? undefined };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ err: error, recipientJid: jid }, "Failed to send message");
    return { success: false, error: message, errorKind: classifySenderError(error) };
  }
}

export async function sendMediaMessage(
  socket: WhatsAppSocket,
  jid: string,
  media: {
    buffer: Buffer;
    type: "image" | "video" | "document" | "audio";
    caption?: string;
    fileName?: string;
    mimetype?: string;
  },
  logger: Logger,
): Promise<SendResult> {
  if (!socket.user) {
    return {
      success: false,
      error: "WhatsApp socket not connected",
      errorKind: "permanent",
    };
  }
  try {
    const normalizedJid = jidNormalizedUser(jid);
    let messageContent: any = {};

    if (media.type === "image") {
      messageContent = { image: media.buffer, caption: media.caption };
      if (media.mimetype) messageContent.mimetype = media.mimetype;
    } else if (media.type === "video") {
      messageContent = { video: media.buffer, caption: media.caption };
      if (media.mimetype) messageContent.mimetype = media.mimetype;
    } else if (media.type === "audio") {
      messageContent = { audio: media.buffer, mimetype: media.mimetype ?? "audio/mp4" };
    } else if (media.type === "document") {
      messageContent = {
        document: media.buffer,
        caption: media.caption,
        fileName: media.fileName,
      };
      if (media.mimetype) messageContent.mimetype = media.mimetype;
    }

    const result = await socket.sendMessage(normalizedJid, messageContent);
    return { success: true, messageId: result?.key.id ?? undefined };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ err: error, recipientJid: jid }, "Failed to send media");
    return { success: false, error: message, errorKind: classifySenderError(error) };
  }
}
