/**
 * Which chats have "save media" switched off, and what the hub's media page reads about them.
 *
 * A chat without a row is on. A row holds one address, and the setting is read through the alias
 * group, so a message under either address of a person counts, before and after a merge.
 */

import { and, gt, inArray, isNull, ne, notLike, type SQL, sql } from "drizzle-orm";

import { getDb } from "../database.ts";
import { UNSTATED_LONG_BYTES, UNSTATED_SHORT_BYTES } from "../media-size.ts";
import { chatDisplayName } from "./chat-display-name.ts";
import { chats, contacts, jidAliases, mediaOffChats, messages } from "./schema.ts";
import { PERSON_SUFFIXES } from "./unanswered.ts";

export { transcribedSeconds } from "./transcribe-queue.ts";

/** The media the autosaver takes. Stickers are left out: they carry no conversation. */
export const SAVED_TYPES = ["audio", "ptt", "image", "video", "document"];

/** The stated size of a message's file, or what a file without one is counted as. */
export const estimatedBytes = () =>
  sql<number>`COALESCE(${messages.fileLength}, CASE WHEN ${messages.mediaType} IN ('document', 'video') THEN ${UNSTATED_LONG_BYTES} ELSE ${UNSTATED_SHORT_BYTES} END)`;

/** Status posts and news channels are never saved on arrival. */
export const fromAChat = (): SQL =>
  and(ne(messages.chatJid, "status@broadcast"), notLike(messages.chatJid, "%@newsletter")) as SQL;

/** Every address of every chat that is off: the rows themselves and the rest of their groups. */
const OFF_ADDRESSES = sql`(
  WITH groups(canonical) AS (
    SELECT COALESCE(a.canonical_jid, o.jid)
    FROM media_off_chats o LEFT JOIN jid_aliases a ON a.jid = o.jid
  )
  SELECT canonical FROM groups
  UNION SELECT jid FROM jid_aliases WHERE canonical_jid IN (SELECT canonical FROM groups)
)`;

/** For a query over `messages`: only the chats that are on. */
export const chatIsOn = (): SQL => sql`${messages.chatJid} NOT IN ${OFF_ADDRESSES}`;

/** Groups and people: what the page lists and can switch. */
const isListed = (address: string): boolean =>
  ["@g.us", ...PERSON_SUFFIXES].some((suffix) => address.endsWith(suffix));

export interface MediaChat {
  /** The canonical address of the alias group. Never leaves the server as it is. */
  address: string;
  /** Every address of the group that is known. */
  addresses: string[];
  /** The chat's or contact's name; it may be a phone number. */
  name: string | null;
  /** Numbers stored for the group, as phone-number addresses. */
  phones: string[];
  files: number;
  bytes: number;
  lastAt: string;
  off: boolean;
}

export interface MediaChatList {
  chats: MediaChat[];
  /** Every file in the store, whatever chat it is in. */
  saved: { files: number; bytes: number };
}

function canonicalOf(): (address: string) => string {
  const rows = getDb()
    .select({ jid: jidAliases.jid, canonical: jidAliases.canonicalJid })
    .from(jidAliases)
    .all();
  const map = new Map(rows.map((row) => [row.jid, row.canonical]));
  return (address) => map.get(address) ?? address;
}

/** Display name and stored numbers, by address. */
function people(): { names: Map<string, string>; phones: Map<string, string[]> } {
  const db = getDb();
  const names = new Map<string, string>();
  for (const row of db.select({ jid: chats.jid, name: chatDisplayName() }).from(chats).all()) {
    if (row.name) names.set(row.jid, row.name);
  }
  const phones = new Map<string, string[]>();
  const add = (address: string, phone: string | null) => {
    if (phone) phones.set(address, [...(phones.get(address) ?? []), phone]);
  };
  for (const row of db.select().from(contacts).all()) add(row.jid, row.phoneNumber);
  for (const row of db.select().from(jidAliases).all()) add(row.jid, row.pnJid);
  return { names, phones };
}

/** One entry per alias group that has messages, in no particular order. */
export function listMediaChats(): MediaChatList {
  const db = getDb();
  const rows = db
    .select({
      address: messages.chatJid,
      files: sql<number>`COUNT(${messages.mediaObjectKey})`,
      bytes: sql<number>`TOTAL(CASE WHEN ${messages.mediaObjectKey} IS NOT NULL THEN ${messages.fileLength} END)`,
      lastAt: sql<string>`MAX(${messages.timestamp})`,
    })
    .from(messages)
    .groupBy(messages.chatJid)
    .all();

  const canonical = canonicalOf();
  const off = new Set(
    db
      .select()
      .from(mediaOffChats)
      .all()
      .map((row) => canonical(row.jid)),
  );
  const { names, phones } = people();

  const saved = { files: 0, bytes: 0 };
  const groups = new Map<string, MediaChat>();
  for (const row of rows) {
    saved.files += row.files;
    saved.bytes += row.bytes;
    const address = row.address as string;
    const key = canonical(address);
    if (!isListed(key)) continue;
    let chat = groups.get(key);
    if (!chat) {
      chat = {
        address: key,
        addresses: [key],
        name: null,
        phones: [],
        files: 0,
        bytes: 0,
        lastAt: "",
        off: off.has(key),
      };
      groups.set(key, chat);
    }
    if (address !== key) chat.addresses.push(address);
    chat.files += row.files;
    chat.bytes += row.bytes;
    if (row.lastAt > chat.lastAt) chat.lastAt = row.lastAt;
  }
  for (const chat of groups.values()) {
    chat.name = chat.addresses.map((a) => names.get(a)).find(Boolean) ?? null;
    chat.phones = chat.addresses.flatMap((a) => [a, ...(phones.get(a) ?? [])]);
  }
  return { chats: [...groups.values()], saved };
}

export interface NotSaved {
  files: number;
  gone: number;
  failed: number;
  /** Over the owner's limit. */
  too_big: number;
  /** Within it, and larger than what the disk takes now. */
  no_space: number;
}

/** Media of the chats that are on, newer than `since`, that is not in the store. */
export function countNotSaved(limits: {
  since: Date;
  maxBytes: number;
  largestThatFits: number;
}): NotSaved {
  const row = getDb()
    .select({
      files: sql<number>`COUNT(*)`,
      gone: sql<number>`TOTAL(${messages.mediaSaveEnded} = 'gone')`,
      failed: sql<number>`TOTAL(${messages.mediaSaveEnded} = 'failed')`,
      too_big: sql<number>`TOTAL(${messages.mediaSaveEnded} IS NULL AND ${messages.fileLength} > ${limits.maxBytes})`,
      no_space: sql<number>`TOTAL(${messages.mediaSaveEnded} IS NULL AND (${messages.fileLength} IS NULL OR ${messages.fileLength} <= ${limits.maxBytes}) AND ${estimatedBytes()} > ${limits.largestThatFits})`,
    })
    .from(messages)
    .where(
      and(
        gt(messages.timestamp, limits.since.toISOString()),
        inArray(messages.mediaType, SAVED_TYPES),
        isNull(messages.mediaObjectKey),
        // Deleted on purpose: not missing.
        sql`${messages.mediaSaveEnded} IS NOT 'deleted'`,
        fromAChat(),
        chatIsOn(),
      ),
    )
    .get();
  return row as NotSaved;
}

/** The canonical address of the listed chat that `matches` picks. */
export function findListedChat(matches: (address: string) => boolean): string | undefined {
  const canonical = canonicalOf();
  return getDb()
    .selectDistinct({ address: messages.chatJid })
    .from(messages)
    .all()
    .map((row) => canonical(row.address as string))
    .find((key) => isListed(key) && matches(key));
}

/**
 * Switch the listed chat that `matches` picks, on its canonical address. Returns false when it
 * picks none. Finding and writing are one transaction, so a merge of two addresses happens before
 * or after it, never between.
 */
export function setMediaChatSave(matches: (address: string) => boolean, save: boolean): boolean {
  return getDb().transaction(
    (tx) => {
      const canonical = canonicalOf();
      const address = findListedChat(matches);
      if (!address) return false;
      const group = [
        address,
        ...tx
          .select({ jid: jidAliases.jid })
          .from(jidAliases)
          .all()
          .map((row) => row.jid)
          .filter((jid) => canonical(jid) === address),
      ];
      if (save) {
        tx.delete(mediaOffChats).where(inArray(mediaOffChats.jid, group)).run();
      } else {
        const updatedAt = new Date().toISOString();
        tx.insert(mediaOffChats)
          .values(group.map((jid) => ({ jid, updatedAt })))
          .onConflictDoNothing()
          .run();
      }
      return true;
    },
    { behavior: "immediate" },
  );
}
