/**
 * The hub's routes for the media page: what is saved, chat by chat, the per-chat switch and the
 * deletion of a chat's files.
 *
 * A chat's name may leave this server, behind the hub's PIN. A JID or a full phone number never
 * does, in an answer or in the log: a chat is named by a keyed hash of its address.
 */

import { createHmac } from "node:crypto";
import type { Logger } from "pino";
import type * as mediaChats from "./db/media-chats.ts";
import type { MediaChat } from "./db/media-chats.ts";
import type { Route } from "./http-router.ts";
import { pairedPhoneDigits } from "./instance-identity.ts";
import { hubOnly, json, readJson } from "./internal-route.ts";
import { createMediaDeleter, type DeletionLimits } from "./media-delete.ts";

export interface MediaRoutesOptions {
  secret: string;
  data: Pick<
    typeof mediaChats,
    "listMediaChats" | "countNotSaved" | "setMediaChatSave" | "transcribedSeconds"
  >;
  /** Whether media is saved as it arrives, and the largest file that is. */
  autosave: boolean;
  maxBytes: number;
  /** Whether there is a media store. Without it nothing is deleted. */
  storeOn: boolean;
  /** The largest file the disk takes now. Without it no file is waiting for space. */
  largestThatFits?: () => number;
  transcription: { enabled: boolean; maxSeconds: number };
  /** A chat was switched on: its skipped files are due now. */
  onSwitchedOn: () => void;
  now?: () => Date;
  deletion?: DeletionLimits;
}

const RECENT_MS = 31 * 24 * 60 * 60 * 1000;
const MAX_CHATS = 10_000;

/** The signs a phone number is written with, the invisible direction marks included. */
const NUMBER_SIGNS = /[\s\p{Pd}\p{Cf}+().]/gu;

/** A name that is a phone number or an address, or holds a full one, is not a name to show. */
function shownName(name: string | null): string | null {
  if (!name || /@(s\.whatsapp\.net|lid|g\.us|hosted)/.test(name)) return null;
  const bare = name.replace(NUMBER_SIGNS, "");
  if (/^\d{8,}$/.test(bare)) return null;
  const runs = name.match(/\d(?:[\s\p{Pd}\p{Cf}+().]*\d)*/gu) ?? [];
  return runs.some((run) => run.replace(NUMBER_SIGNS, "").length >= 10) ? null : name;
}

/** A number of files or of bytes. */
const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

function last4(chat: MediaChat): { last4?: string } {
  const digits = chat.phones.map((phone) => pairedPhoneDigits(phone)).find(Boolean);
  return digits ? { last4: digits.slice(-4) } : {};
}

export function mediaRoutes(media: MediaRoutesOptions, logger: Logger): Route[] {
  const { secret, data, now = () => new Date() } = media;
  const idOf = (address: string): string =>
    createHmac("sha256", secret).update(address).digest().subarray(0, 16).toString("base64url");
  const deleteFiles = createMediaDeleter(logger, media.storeOn, media.deletion);

  const overview = () => {
    const at = now();
    const { chats, saved } = data.listMediaChats();
    chats.sort((a, b) => b.bytes - a.bytes || b.lastAt.localeCompare(a.lastAt));
    return {
      autosave: media.autosave,
      saved,
      not_saved: data.countNotSaved({
        since: new Date(at.getTime() - RECENT_MS),
        maxBytes: media.maxBytes,
        largestThatFits: media.largestThatFits?.() ?? Number.POSITIVE_INFINITY,
      }),
      transcription: {
        enabled: media.transcription.enabled,
        seconds: Math.round(data.transcribedSeconds(at)),
        max_seconds: media.transcription.maxSeconds,
      },
      chats: chats.slice(0, MAX_CHATS).map((chat) => {
        const name = shownName(chat.name);
        return {
          id: idOf(chat.address),
          name,
          ...(name === null ? last4(chat) : {}),
          kind: chat.address.endsWith("@g.us") ? "group" : "person",
          files: chat.files,
          bytes: chat.bytes,
          last: chat.lastAt.slice(0, 10),
          save: !chat.off,
        };
      }),
      ...(chats.length > MAX_CHATS ? { truncated: true } : {}),
    };
  };

  /** A database error answers an empty object; only its code is logged, never names or addresses. */
  const answer = async (
    res: Parameters<Route["handler"]>[1],
    work: () => void | Promise<void>,
  ): Promise<void> => {
    try {
      await work();
    } catch (err) {
      logger.error({ code: (err as { code?: string }).code }, "the media page's request failed");
      json(res, 500, {});
    }
  };

  return [
    {
      method: "GET",
      path: "/internal/media",
      handler: hubOnly(secret, async (_req, res) => answer(res, () => json(res, 200, overview()))),
    },
    {
      method: "POST",
      path: "/internal/media/chat",
      handler: hubOnly(secret, async (req, res) => {
        const body = await readJson(req);
        const { id, save } = body ?? {};
        if (typeof id !== "string" || typeof save !== "boolean") {
          return json(res, 400, { error: "body" });
        }
        answer(res, () => {
          if (!data.setMediaChatSave((address) => idOf(address) === id, save)) {
            return json(res, 404, { error: "unknown" });
          }
          logger.info({ save }, "the hub switched saving a chat's media");
          if (save) media.onSwitchedOn();
          json(res, 200, { id, save });
        });
      }),
    },
    {
      method: "POST",
      path: "/internal/media/chat/delete",
      handler: hubOnly(secret, async (req, res) => {
        const body = await readJson(req);
        const { id, files, bytes } = body ?? {};
        if (typeof id !== "string" || !isCount(files) || !isCount(bytes)) {
          return json(res, 400, { error: "body" });
        }
        await answer(res, async () => {
          const done = await deleteFiles((address) => idOf(address) === id, { files, bytes });
          if (done.status === 404) return json(res, 404, { error: "unknown" });
          const { status, ...left } = done;
          json(res, status, { id, ...left });
        });
      }),
    },
  ];
}
