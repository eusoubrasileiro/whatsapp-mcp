import { normalizeJid } from "@amiticia/baileys-client";
import { z } from "zod";

import { assertSocketActive } from "../../actions.ts";
import { summarizeFileInput } from "../../file-input-summary.ts";
import { resolveRecipient } from "../../recipient.ts";
import { assertSendAccepted, getSendAckWaitMs, isPresendCheckEnabled } from "../../send-guard.ts";
import { applySendPolicy } from "../../send-policy.ts";
import { resolveUploadLink, uploadLinks } from "../../upload-links.ts";
import { sendWhatsAppMedia, sendWhatsAppMessage } from "../../whatsapp.ts";
import { formatFileSent, formatMessageSent } from "./send-results.ts";
import type { ToolDeps, ToolRegistrar } from "./types.ts";

const ALLOW_COLD_DESCRIPTION =
  "Send even though this contact has never messaged this account (a cold first contact). " +
  "Cold reach-outs are what get a WhatsApp account restricted, so use this ONLY when the " +
  "person explicitly asked to be contacted — never to work around the refusal in bulk. " +
  "On an instance configured with SEND_COLD_OVERRIDE=deny this parameter is IGNORED and " +
  "the send is still refused; the refusal says so. Default false.";

const UPLOAD_PLACEHOLDER = "<MCP host>/upload";

/**
 * Where an agent POSTs bytes before `send_file`: the operator's UPLOAD_PUBLIC_URL when it is an
 * http(s) URL, otherwise the generic placeholder the hint always used. A deploy that serves each
 * number under a path (https://host/<label>/upload) cannot be guessed from "<MCP host>".
 */
function uploadTarget(configured: string | undefined): string {
  const value = configured?.trim();
  if (!value) return UPLOAD_PLACEHOLDER;
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:" ? value : UPLOAD_PLACEHOLDER;
  } catch {
    return UPLOAD_PLACEHOLDER;
  }
}

/**
 * The account's own JIDs — phone-number (`user.id`) and LID (`user.lid`).
 *
 * Same source `whatsapp.ts` uses to detect the self-chat on the inbound side.
 * Here it keeps the cold-contact guard from refusing a reply into your own
 * self-chat, which by construction has no inbound history.
 */
function ownJidsOf(socket: ReturnType<typeof assertSocketActive>): string[] {
  const user = socket.user as { id?: string; lid?: string } | undefined;
  return [user?.id, user?.lid].filter((jid): jid is string => Boolean(jid)).map(normalizeJid);
}

export function registerSendingTools(server: ToolRegistrar, deps: ToolDeps): void {
  const { mcpLogger, waLogger } = deps;
  const identity = deps.identity ?? null;
  const uploadTo = uploadTarget(process.env.UPLOAD_PUBLIC_URL);
  // A one-time link needs somewhere public to point: the store and the operator's upload address.
  const linkBase =
    process.env.S3_ENABLED === "true" && uploadTo !== UPLOAD_PLACEHOLDER ? uploadTo : null;

  /**
   * Verify the recipient exists and upgrade it to its canonical LID.
   *
   * Runs before every send so a mistyped number fails without spending a
   * reach-out — see `recipient.ts` for why that matters.
   */
  async function resolveTarget(socket: ReturnType<typeof assertSocketActive>, jid: string) {
    if (!isPresendCheckEnabled()) return jid;
    return resolveRecipient(socket, jid, waLogger);
  }

  server.addTool({
    name: "send_message",
    description:
      "Send a text message to a contact or group. The recipient is verified before sending: " +
      "a number that is not on WhatsApp is rejected outright, and a phone JID is upgraded to " +
      "its canonical @lid. If the server refuses the message, this tool THROWS rather than " +
      "reporting success — do not build phone JIDs by hand, resolve them with search_contacts. " +
      "Sends are also paced and a contact who has never messaged this account is refused, " +
      "because cold reach-outs get the number restricted.",
    parameters: z.object({
      recipient: z
        .string()
        .describe("Recipient JID (e.g., 'number@s.whatsapp.net' or 'group@g.us')"),
      message: z.string().min(1).describe("The text message to send"),
      allow_cold_contact: z.boolean().optional().default(false).describe(ALLOW_COLD_DESCRIPTION),
    }),
    execute: async ({ recipient, message, allow_cold_contact }) => {
      mcpLogger.info(`[MCP Tool] Executing send_message to ${recipient}`);
      const socket = assertSocketActive();

      const normalizedRecipient = normalizeJid(recipient);
      if (!normalizedRecipient.includes("@")) {
        throw new Error(`Invalid recipient format: "${recipient}". JID must contain "@".`);
      }

      const target = await resolveTarget(socket, normalizedRecipient);
      await applySendPolicy({
        socket,
        jid: target,
        logger: waLogger,
        isText: true,
        text: message,
        allowCold: allow_cold_contact,
        ownJids: ownJidsOf(socket),
      });

      const result = await sendWhatsAppMessage(waLogger, target, message);

      if (result?.key?.id) {
        // sendMessage() resolving only means "written to the socket". Wait for a
        // possible refusal so we never report a phantom delivery.
        await assertSendAccepted(result.key.id, target, getSendAckWaitMs());
        return formatMessageSent(target, result.key.id, identity);
      } else {
        throw new Error(`Failed to send message to ${target}.`);
      }
    },
  });

  server.addTool({
    name: "send_file",
    description:
      "Send a file (image, video, document, audio) to a contact or group. file_path accepts: (a) http(s) URL, (b) base64 data: URL — context-heavy, only viable for tiny payloads, (c) absolute path of a file ON THE MCP SERVER, inside its send directory (SEND_FILE_LOCAL_DIR, default <data dir>/outbox; any other path is refused) — NOT your local disk: the server runs in a remote Docker container and cannot read host files. To send a host-disk file: POST raw bytes to `<MCP host>/upload` (Bearer auth = MCP_AUTH_TOKEN), receive `{url}`, then pass that URL here. Google Drive and Dropbox share links work as they are, when the file is shared with anyone who has the link. No key to upload with? Call create_upload_link and pass that link here once a file is on it. Max 16 MB. For type=image the bytes must be JPEG or PNG (WebP screenshots are rejected — convert to PNG first).",
    parameters: z.object({
      recipient: z.string().describe("Recipient JID"),
      file_path: z
        .string()
        .describe(
          `http(s) URL, base64 data: URL, or server-side absolute path. To send a local host file with a remote MCP, upload it to ${uploadTo} first and pass the returned URL${linkBase ? ", or pass a create_upload_link link once a file is on it" : ""}. Max 16 MB.`,
        ),
      caption: z.string().optional().describe("Optional caption for images/videos/documents"),
      type: z
        .enum(["image", "video", "document", "audio"])
        .optional()
        .default("image")
        .describe(
          "Type of the media. For 'image': only JPEG/PNG bytes are accepted (WebP rejected — convert to PNG first). For 'video': MP4/3GPP only. For 'audio': AAC/AMR/MP3/M4A/OGG. (default: image)",
        ),
      allow_cold_contact: z.boolean().optional().default(false).describe(ALLOW_COLD_DESCRIPTION),
    }),
    execute: async ({ recipient, file_path, caption, type, allow_cold_contact }) => {
      mcpLogger.info(
        `[MCP Tool] Executing send_file to ${recipient}: ${summarizeFileInput(file_path)}`,
      );
      const socket = assertSocketActive();

      const normalizedRecipient = normalizeJid(recipient);
      const target = await resolveTarget(socket, normalizedRecipient);
      // isText: false — media has no plausible typing indicator, so none is faked.
      await applySendPolicy({
        socket,
        jid: target,
        logger: waLogger,
        isText: false,
        allowCold: allow_cold_contact,
        ownJids: ownJidsOf(socket),
      });

      let result: Awaited<ReturnType<typeof sendWhatsAppMedia>>;
      try {
        result = await sendWhatsAppMedia(
          waLogger,
          target,
          resolveUploadLink(file_path, linkBase),
          caption,
          type,
        );
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to send ${type} to ${target}: ${reason}`);
      }

      if (result?.key?.id) {
        await assertSendAccepted(result.key.id, target, getSendAckWaitMs());
        return formatFileSent(type, target, result.key.id, identity);
      } else {
        throw new Error(
          `Failed to send ${type} to ${target} (no message ID returned — socket may be disconnected)`,
        );
      }
    },
  });

  if (!linkBase) return;
  const base = linkBase;

  server.addTool({
    name: "create_upload_link",
    description:
      "Get a one-time link for putting ONE file on this server, without its key. Either give the link to the person: it opens a page where they pick the file (handy from a phone), or POST the raw bytes to it yourself, with no Authorization header. Then pass the SAME link to send_file as file_path, once the file is on it. The link takes an upload for 30 minutes, then stands for that file for 24 hours. Treat it like a password: anyone holding it can upload one file.",
    parameters: z.object({}),
    execute: async () => {
      mcpLogger.info("[MCP Tool] Executing create_upload_link");
      const link = uploadLinks.issue();
      const url = new URL(base);
      url.searchParams.set("t", link.token);
      return JSON.stringify(
        {
          upload_link: url.href,
          upload_until: new Date(link.expiresAt).toISOString(),
          next: "Share the link, or POST the file's bytes to it. Once uploaded, call send_file with file_path set to this same link.",
        },
        null,
        2,
      );
    },
  });
}
