/** `GET /internal/media` and `POST /internal/media/chat`, over HTTP and a real SQLite database. */
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getDb,
  initializeDatabase,
  resetDatabase,
  storeChat,
  storeContact,
  storeMessage,
  updateMessageMediaObjectKey,
} from "../database.ts";
import * as mediaData from "../db/media-chats.ts";
import { recordMediaSaveTry } from "../db/media-queue.ts";
import { addTranscribedSeconds } from "../db/transcribe-queue.ts";
import type { MediaRoutesOptions } from "../media-routes.ts";
import { createQrServer } from "../qr-server.ts";
import { stateOf } from "./helpers/connection-state.ts";
import { listenOnLoopback } from "./helpers/listen.ts";
import { recordingLogger } from "./helpers/recording-logger.ts";

const SECRET = "hub-secret-0123456789abcdef-0123456789";
const NOW = new Date("2026-12-29T12:00:00Z");
const DAY = 86_400_000;
const GROUP = "120363000000000001@g.us";
const NAMED = "111222333@lid";
const NUMBERED = "5531988881234@s.whatsapp.net";
const open: Array<() => Promise<void>> = [];

const idOf = (address: string) =>
  createHmac("sha256", SECRET).update(address).digest().subarray(0, 16).toString("base64url");

interface Answer {
  not_saved: unknown;
  saved: { files: number };
  chats: Array<{ name: string | null; last4?: string; bytes: number; save: boolean }>;
  truncated?: boolean;
}

let sent = 0;
function message(chat: string, over: Record<string, unknown> = {}): string {
  const id = `m${++sent}`;
  storeMessage({
    id,
    chat_jid: chat,
    sender: chat,
    content: "hello",
    timestamp: new Date(NOW.getTime() - 60_000),
    is_from_me: false,
    ...over,
  } as never);
  return id;
}
const media = (chat: string, over: Record<string, unknown> = {}) =>
  message(chat, {
    media_type: "image",
    media_key: "a2V5",
    direct_path: "/v/x",
    file_length: 100,
    ...over,
  });
const saved = (chat: string, over: Record<string, unknown> = {}) => {
  const id = media(chat, over);
  updateMessageMediaObjectKey(id, chat, `t/default/x/${id}.jpg`);
  return id;
};

async function start(over: Partial<MediaRoutesOptions> = {}, withMedia = true) {
  const { logger, lines } = recordingLogger("trace");
  const onSwitchedOn = vi.fn();
  const server = createQrServer(logger, () => stateOf({ status: "connected" }), {
    media: withMedia
      ? {
          secret: SECRET,
          data: mediaData,
          autosave: true,
          maxBytes: 1000,
          storeOn: true,
          transcription: { enabled: true, maxSeconds: 144_000 },
          onSwitchedOn,
          now: () => NOW,
          ...over,
        }
      : null,
  });
  const url = await listenOnLoopback(server, open);
  const headers = { authorization: `Bearer ${SECRET}` };
  return {
    url,
    lines,
    onSwitchedOn,
    list: async () => {
      const res = await fetch(`${url}/internal/media`, { headers });
      return { status: res.status, text: await res.text() };
    },
    body: async () => (await (await fetch(`${url}/internal/media`, { headers })).json()) as Answer,
    put: async (body: unknown) => {
      const res = await fetch(`${url}/internal/media/chat`, {
        method: "POST",
        headers,
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    },
  };
}

beforeEach(() => initializeDatabase(":memory:"));
afterEach(async () => {
  await Promise.all(open.splice(0).map((close) => close()));
  resetDatabase();
});

describe("who may ask", () => {
  it("answers an empty 401 without the hub secret, and changes nothing", async () => {
    saved(GROUP);
    const { url } = await start();
    const tries: Array<[string, RequestInit]> = [
      ["/internal/media", {}],
      ["/internal/media", { headers: { authorization: "Bearer wrong" } }],
      [
        "/internal/media/chat",
        { method: "POST", body: JSON.stringify({ id: idOf(GROUP), save: false }) },
      ],
    ];
    for (const [route, init] of tries) {
      const res = await fetch(`${url}${route}`, init);
      expect([res.status, await res.text()]).toEqual([401, ""]);
    }
    expect(mediaData.listMediaChats().chats[0]?.off).toBe(false);
  });

  it("has no such routes without a hub secret", async () => {
    const { list } = await start({}, false);
    expect((await list()).status).toBe(404);
  });
});

describe("GET /internal/media", () => {
  it("answers the totals and the chats, the largest first, then the most recent", async () => {
    storeChat({ jid: GROUP, name: "Family" });
    saved(GROUP, { file_length: 500 });
    saved(GROUP, { file_length: 400 });
    message(GROUP);
    storeContact({ jid: NAMED, name: "Maria" });
    message(NAMED, { timestamp: new Date(NOW.getTime() - 3 * DAY) });
    message(NUMBERED, { timestamp: new Date(NOW.getTime() - 2 * DAY) });
    addTranscribedSeconds(NOW, 671.6);
    const { body } = await start();

    expect(await body()).toEqual({
      autosave: true,
      saved: { files: 2, bytes: 900 },
      not_saved: { files: 0, gone: 0, failed: 0, too_big: 0, no_space: 0 },
      transcription: { enabled: true, seconds: 672, max_seconds: 144_000 },
      chats: [
        {
          id: idOf(GROUP),
          name: "Family",
          kind: "group",
          files: 2,
          bytes: 900,
          last: "2026-12-29",
          save: true,
        },
        {
          id: idOf(NUMBERED),
          name: null,
          last4: "1234",
          kind: "person",
          files: 0,
          bytes: 0,
          last: "2026-12-27",
          save: true,
        },
        {
          id: idOf(NAMED),
          name: "Maria",
          kind: "person",
          files: 0,
          bytes: 0,
          last: "2026-12-26",
          save: true,
        },
      ],
    });
  });

  it("counts what was not saved of the last 31 days, for chats that are on", async () => {
    media(GROUP);
    const gone = media(GROUP);
    recordMediaSaveTry({ id: gone, chat_jid: GROUP }, { attempts: 1, ended: "gone" });
    const failed = media(GROUP, { file_length: 5000 });
    recordMediaSaveTry({ id: failed, chat_jid: GROUP }, { attempts: 6, ended: "failed" });
    media(GROUP, { file_length: 1001 });
    media(GROUP, { file_length: 1000 });
    saved(GROUP);
    media(GROUP, { timestamp: new Date(NOW.getTime() - 30 * DAY) });
    media(GROUP, { timestamp: new Date(NOW.getTime() - 32 * DAY) });
    media(GROUP, { media_type: "sticker" });
    media("1@newsletter");
    media("status@broadcast");
    media(NAMED);
    const { body, put } = await start();
    await put({ id: idOf(NAMED), save: false });

    expect((await body()).not_saved).toEqual({
      files: 6,
      gone: 1,
      failed: 1,
      too_big: 1,
      no_space: 0,
    });
  });

  it("leaves the deleted files out of what was not saved, and only them", async () => {
    media(GROUP);
    const deleted = media(GROUP);
    getDb().run(`UPDATE messages SET media_save_ended = 'deleted' WHERE id = '${deleted}'`);
    const { body } = await start();

    expect((await body()).not_saved).toMatchObject({ files: 1, gone: 0, failed: 0 });
  });

  it("says how many wait for disk space, apart from those over the owner's limit", async () => {
    media(GROUP, { file_length: 600 });
    media(GROUP, { file_length: 400 });
    media(GROUP, { file_length: null, media_type: "document" });
    media(GROUP, { file_length: 1001 });
    const failed = media(GROUP, { file_length: 700 });
    recordMediaSaveTry({ id: failed, chat_jid: GROUP }, { attempts: 6, ended: "failed" });
    const { body } = await start({ largestThatFits: () => 500 });

    expect((await body()).not_saved).toEqual({
      files: 5,
      gone: 0,
      failed: 1,
      too_big: 1,
      no_space: 2,
    });
  });

  it("shows one person under two addresses as one chat", async () => {
    saved(NUMBERED);
    saved(NAMED);
    getDb().run(`INSERT INTO jid_aliases (jid, canonical_jid, pn_jid) VALUES
      ('${NUMBERED}', '${NAMED}', '${NUMBERED}'), ('${NAMED}', '${NAMED}', '${NUMBERED}')`);
    const { body } = await start();

    expect((await body()).chats).toEqual([
      expect.objectContaining({ id: idOf(NAMED), files: 2, bytes: 200, last4: "1234" }),
    ]);
  });

  it("adds the last four digits only to a chat that has no name", async () => {
    storeContact({ jid: NUMBERED, name: "Ana" });
    message(NUMBERED);
    const { body } = await start();

    const [chat] = (await body()).chats;
    expect(chat?.name).toBe("Ana");
    expect(chat).not.toHaveProperty("last4");
  });

  it("leaks no JID, phone number or newsletter, in the answers or the log", async () => {
    const numbers = [
      "5531988880001",
      "5531988880002",
      "5531988880003",
      "5531988880004",
      "5531988880005",
      "5531988880006",
      "5531988880007",
    ];
    const jids = numbers.map((n) => `${n}@s.whatsapp.net`);
    storeContact({ jid: jids[0]!, phoneNumber: jids[0] });
    storeContact({ jid: jids[1]!, name: "+55 31 98888-0002" });
    storeContact({ jid: jids[2]!, notify: "‪+55 (31) 98888‑0003‬" });
    storeContact({ jid: jids[3]!, name: "João +55 31 98888-0004" });
    storeContact({ jid: jids[4]!, name: jids[4] });
    storeContact({ jid: jids[5]!, name: "8888-0006" });
    storeContact({ jid: jids[6]!, name: "Turma 2024-2025" });
    for (const jid of jids) message(jid);
    storeContact({ jid: "99887766554433@lid", phoneNumber: "5531977776666@s.whatsapp.net" });
    message("99887766554433@lid");
    storeChat({ jid: "5531999990000-1600000000@g.us", name: "5531999990000-1600000000" });
    message("5531999990000-1600000000@g.us");
    storeChat({ jid: "120363999@newsletter", name: "News" });
    media("120363999@newsletter");
    message("status@broadcast");
    message("123@broadcast");
    const { list, put, lines } = await start();
    const answer = await list();
    const switched = await put({ id: idOf(jids[0]!), save: false });
    const { chats } = JSON.parse(answer.text) as Answer;

    expect(chats).toHaveLength(9);
    const names = chats.map((c) => c.name).filter(Boolean);
    expect(names).toEqual(["Turma 2024-2025"]);
    expect(chats.map((c) => c.last4)).toEqual(expect.arrayContaining(["0001", "0006", "6666"]));
    const everything = answer.text + JSON.stringify(switched.body) + lines.join("");
    for (const secret of [...numbers, "@", "News", "8888-000", "99887766554433", "999990000"]) {
      expect(everything).not.toContain(secret);
    }
  });

  it("answers an empty list on an empty database", async () => {
    const { body } = await start({
      autosave: false,
      transcription: { enabled: false, maxSeconds: 0 },
    });
    expect(await body()).toEqual({
      autosave: false,
      saved: { files: 0, bytes: 0 },
      not_saved: { files: 0, gone: 0, failed: 0, too_big: 0, no_space: 0 },
      transcription: { enabled: false, seconds: 0, max_seconds: 0 },
      chats: [],
    });
  });

  it("cuts the list at 10,000 chats and says so; the totals still count everything", async () => {
    const insert = (from: number, to: number) =>
      getDb().run(`
        WITH RECURSIVE n(i) AS (SELECT ${from} UNION ALL SELECT i + 1 FROM n WHERE i < ${to})
        INSERT INTO messages (id, chat_jid, timestamp, file_length, media_object_key)
        SELECT 'b' || i, i || '@g.us', '2026-12-29T00:00:00.000Z', i, 'k' || i FROM n`);
    getDb().run("PRAGMA foreign_keys = OFF");
    insert(1, 10_000);
    const { body } = await start();
    const full = await body();
    expect([full.chats.length, "truncated" in full]).toEqual([10_000, false]);

    insert(10_001, 10_001);
    const cut = await body();
    expect([cut.chats.length, cut.truncated, cut.saved.files]).toEqual([10_000, true, 10_001]);
    expect(cut.chats[9999]?.bytes).toBe(2);
  });

  it("answers in under a second with 150,000 messages and 2,000 chats", async () => {
    getDb().run("PRAGMA foreign_keys = OFF");
    getDb().run(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
      INSERT INTO chats (jid) SELECT i || '@lid' FROM n`);
    getDb().run(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
      INSERT INTO contacts (jid, name) SELECT i || '@lid', 'Person ' || i FROM n`);
    getDb().run(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 150000)
      INSERT INTO messages (id, chat_jid, content, timestamp, media_type, file_length, media_object_key)
      SELECT 'p' || i, (i % 2000 + 1) || '@lid', printf('%.200c', 'x'),
        strftime('%Y-%m-%dT%H:%M:%fZ', '2026-12-29', '-' || i || ' minutes'),
        CASE WHEN i % 5 = 0 THEN 'image' END, 1000,
        CASE WHEN i % 10 = 0 THEN 'k' || i END
      FROM n`);
    const { body } = await start();

    const began = performance.now();
    const answer = await body();
    const took = performance.now() - began;

    expect([answer.chats.length, answer.saved.files]).toEqual([2000, 15_000]);
    expect(took).toBeLessThan(1000);
  }, 60_000);

  it("answers 500 with an empty object when the database fails, naming nothing in the log", async () => {
    const data = {
      ...mediaData,
      listMediaChats: () => {
        throw Object.assign(new Error(`bad row ${NUMBERED}`), { code: "SQLITE_CORRUPT" });
      },
    };
    const { list, lines } = await start({ data });

    expect(await list()).toEqual({ status: 500, text: "{}" });
    expect(lines.join("")).toContain("SQLITE_CORRUPT");
    expect(lines.join("")).not.toContain("5531988881234");
  });
});

describe("POST /internal/media/chat", () => {
  it("switches a chat off and on, and wakes the autosaver only when switching on", async () => {
    saved(GROUP);
    const { put, body, onSwitchedOn } = await start();
    const id = idOf(GROUP);

    expect(await put({ id, save: false })).toEqual({ status: 200, body: { id, save: false } });
    expect(await put({ id, save: false })).toEqual({ status: 200, body: { id, save: false } });
    expect((await body()).chats[0]).toMatchObject({ save: false, files: 1 });
    expect(onSwitchedOn).not.toHaveBeenCalled();

    expect(await put({ id, save: true })).toEqual({ status: 200, body: { id, save: true } });
    expect((await body()).chats[0]?.save).toBe(true);
    expect(onSwitchedOn).toHaveBeenCalledTimes(1);
  });

  it("answers 404 for an id of no listed chat", async () => {
    message("120363999@newsletter");
    const { put, onSwitchedOn } = await start();
    for (const id of ["nothing", idOf("120363999@newsletter")]) {
      expect((await put({ id, save: true })).status).toBe(404);
    }
    expect(onSwitchedOn).not.toHaveBeenCalled();
  });

  it("answers 400 for a malformed body or one over 2048 bytes", async () => {
    saved(GROUP);
    const { put } = await start();
    const id = idOf(GROUP);
    for (const bad of [
      "not json",
      "[]",
      {},
      { id },
      { save: false },
      { id: 7, save: false },
      { id, save: "false" },
      { id, save: false, pad: "x".repeat(2100) },
    ]) {
      expect((await put(bad)).status).toBe(400);
    }
    expect(mediaData.listMediaChats().chats[0]?.off).toBe(false);
  });

  it("answers 500 with an empty object when the write fails, and changes nothing", async () => {
    saved(GROUP);
    getDb().run(`CREATE TRIGGER full BEFORE INSERT ON media_off_chats
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    const { put, lines } = await start();

    expect(await put({ id: idOf(GROUP), save: false })).toEqual({ status: 500, body: {} });
    expect(mediaData.listMediaChats().chats[0]?.off).toBe(false);
    expect(lines.join("")).toContain("SQLITE_CONSTRAINT_TRIGGER");
    expect(lines.join("")).not.toContain(GROUP);
  });
});
