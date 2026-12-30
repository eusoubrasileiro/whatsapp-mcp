/** `POST /internal/media/chat/delete`, over HTTP, a SQLite file and an in-memory store. */
import { createHmac } from "node:crypto";
import path from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getDb,
  getMessageById,
  initializeDatabase,
  resetDatabase,
  storeMessage,
  updateMessageMediaObjectKey,
} from "../database.ts";
import * as mediaData from "../db/media-chats.ts";
import { saveMediaText } from "../db/media-text-store.ts";
import type { MediaRoutesOptions } from "../media-routes.ts";
import { createQrServer } from "../qr-server.ts";
import { resetStorageClient, setStorageClient } from "../storage.ts";
import { stateOf } from "./helpers/connection-state.ts";
import { listenOnLoopback } from "./helpers/listen.ts";
import { memoryStore, tempData } from "./helpers/media.ts";
import { recordingLogger } from "./helpers/recording-logger.ts";

const SECRET = "hub-secret-0123456789abcdef-0123456789";
const GROUP = "120363000000000001@g.us";
const OTHER = "120363000000000002@g.us";
const LID = "111222333@lid";
const PN = "5531988881234@s.whatsapp.net";

const idOf = (address: string) =>
  createHmac("sha256", SECRET).update(address).digest().subarray(0, 16).toString("base64url");

const open: Array<() => Promise<void>> = [];
let store: ReturnType<typeof memoryStore>;
let data: ReturnType<typeof tempData>;
let sent = 0;

/** A message of `chat` whose 100-byte file is in the store. */
function saved(chat: string, over: Record<string, unknown> = {}): { id: string; key: string } {
  const id = `m${++sent}`;
  storeMessage({
    id,
    chat_jid: chat,
    sender: chat,
    content: "hello",
    timestamp: new Date(),
    is_from_me: false,
    media_type: "image",
    file_length: 100,
    ...over,
  } as never);
  const key = `t/default/${chat}/${id}.jpg`;
  store.objects.set(key, Buffer.from("x"));
  updateMessageMediaObjectKey(id, chat, key);
  return { id, key };
}
const many = (chat: string, count: number) => Array.from({ length: count }, () => saved(chat));
const keyOf = (id: string, chat: string) => getMessageById(id, chat)?.media_object_key ?? null;
const ended = (id: string) =>
  getDb().get<{ ended: string | null }>(
    sql`SELECT media_save_ended AS ended FROM messages WHERE id = ${id}`,
  )?.ended;

async function start(deletion?: MediaRoutesOptions["deletion"], storeOn = true) {
  const { logger, lines } = recordingLogger("trace");
  const server = createQrServer(logger, () => stateOf({ status: "connected" }), {
    media: {
      secret: SECRET,
      data: mediaData,
      autosave: true,
      maxBytes: 1000,
      transcription: { enabled: true, maxSeconds: 144_000 },
      onSwitchedOn: () => {},
      storeOn,
      ...(deletion ? { deletion } : {}),
    },
  });
  const url = await listenOnLoopback(server, open);
  const post = async (body: unknown, authorization = `Bearer ${SECRET}`) => {
    const res = await fetch(`${url}/internal/media/chat/delete`, {
      method: "POST",
      headers: { authorization },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  return {
    lines,
    post,
    remove: (chat: string, files: number, bytes = files * 100) =>
      post({ id: idOf(chat), files, bytes }),
  };
}

beforeEach(() => {
  data = tempData();
  initializeDatabase(path.join(data.dir, "whatsapp.db"));
  store = memoryStore();
  setStorageClient(store.client);
});
afterEach(async () => {
  await Promise.all(open.splice(0).map((close) => close()));
  resetDatabase();
  resetStorageClient();
  data.remove();
});

/** Replace the store's removal; `real` is the in-memory one. */
function onRemove(fake: (key: string, real: () => Promise<void>) => Promise<void>) {
  const client = store.client as unknown as {
    removeObject: (bucket: string, key: string) => Promise<void>;
  };
  const real = client.removeObject;
  client.removeObject = (bucket, key) => fake(key, () => real(bucket, key));
}

describe("deleting the saved files of one chat", () => {
  it("removes its objects, and no other chat's; messages and their texts stay", async () => {
    const [a, b] = many(GROUP, 2);
    saveMediaText({ id: a!.id, chat_jid: GROUP }, { text: "a cat", model: "v" });
    const kept = saved(OTHER);
    const { remove, lines } = await start();

    expect(await remove(GROUP, 2)).toEqual({
      status: 200,
      body: { id: idOf(GROUP), deleted: 2, files: 0, bytes: 0 },
    });
    expect([...store.objects.keys()]).toEqual([kept.key]);
    expect(keyOf(kept.id, OTHER)).toBe(kept.key);
    for (const { id } of [a!, b!]) {
      expect([keyOf(id, GROUP), ended(id)]).toEqual([null, "deleted"]);
      expect(getMessageById(id, GROUP)?.content).toBe("hello");
    }
    expect(getMessageById(a!.id, GROUP)?.media_text?.text).toBe("a cat");
    const log = lines.join("");
    for (const private_ of [GROUP, idOf(GROUP), a!.key]) expect(log).not.toContain(private_);
  });

  it("takes both addresses of a person", async () => {
    saved(PN);
    saved(LID);
    getDb().run(
      sql.raw(`INSERT INTO jid_aliases (jid, canonical_jid, pn_jid) VALUES
      ('${PN}', '${LID}', '${PN}'), ('${LID}', '${LID}', '${PN}')`),
    );
    const { remove } = await start();

    expect((await remove(LID, 2)).body).toMatchObject({ deleted: 2, files: 0 });
    expect(store.objects.size).toBe(0);
  });

  it("takes 100 files a request, 8 at a time", async () => {
    many(GROUP, 250);
    let now = 0;
    let most = 0;
    onRemove(async (_key, real) => {
      most = Math.max(most, ++now);
      await new Promise((resolve) => setTimeout(resolve, 1));
      await real();
      now--;
    });
    const { remove } = await start();
    const answers = [];
    let left = { files: 250, bytes: 25_000 };
    while (left.files > 0) {
      const { status, body } = await remove(GROUP, left.files, left.bytes);
      left = body;
      answers.push([status, body.deleted, body.files, body.bytes]);
    }

    expect(answers).toEqual([
      [200, 100, 150, 15_000],
      [200, 100, 50, 5000],
      [200, 50, 0, 0],
    ]);
    expect(most).toBe(8);
  });

  it("starts no new removal once its time to start is over", async () => {
    many(GROUP, 20);
    onRemove(async (_key, real) => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      await real();
    });
    const { remove } = await start({ startForMs: 30 });

    expect((await remove(GROUP, 20)).body).toMatchObject({ deleted: 8, files: 12 });
  });

  it.each([
    ["number of files", 3, 200],
    ["total size", 2, 201],
  ])("answers 409 and deletes nothing when the %s changed", async (_what, files, bytes) => {
    many(GROUP, 2);
    const { remove } = await start();

    expect(await remove(GROUP, files, bytes)).toEqual({
      status: 409,
      body: { id: idOf(GROUP), files: 2, bytes: 200 },
    });
    expect(store.objects.size).toBe(2);
  });

  it("deletes once when asked twice at the same time", async () => {
    many(GROUP, 3);
    const { remove } = await start();
    const answers = await Promise.all([remove(GROUP, 3), remove(GROUP, 3)]);

    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(answers.find((a) => a.status === 409)?.body).toMatchObject({ files: 0, bytes: 0 });
  });

  it("clears a row whose object is not there", async () => {
    const { id, key } = saved(GROUP);
    store.objects.delete(key);
    onRemove(async () => {
      throw Object.assign(new Error("missing"), { code: "NoSuchKey" });
    });
    const { remove } = await start();

    expect((await remove(GROUP, 1)).body).toMatchObject({ deleted: 1, files: 0 });
    expect(keyOf(id, GROUP)).toBeNull();
  });

  it("answers 502 with what is left when the store refuses, and a repeat finishes", async () => {
    many(GROUP, 30);
    let calls = 0;
    let refuse = true;
    onRemove(async (_key, real) => {
      if (refuse && ++calls === 3) throw new Error("refused");
      await new Promise((resolve) => setTimeout(resolve, 5));
      await real();
    });
    const { remove } = await start();

    // The other 7 under way are waited for; no other one starts.
    expect(await remove(GROUP, 30)).toEqual({
      status: 502,
      body: { id: idOf(GROUP), deleted: 7, files: 23, bytes: 2300 },
    });
    expect(store.objects.size).toBe(23);
    refuse = false;
    expect((await remove(GROUP, 23)).body).toMatchObject({ deleted: 23, files: 0 });
    expect(store.objects.size).toBe(0);
  });

  it("answers 502 when the database refuses the row, which a repeat clears", async () => {
    const { id, key } = saved(GROUP);
    getDb().run(sql`CREATE TRIGGER full BEFORE UPDATE OF media_object_key ON messages
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    const { remove, lines } = await start();

    expect(await remove(GROUP, 1)).toMatchObject({ status: 502, body: { deleted: 0, files: 1 } });
    expect(keyOf(id, GROUP)).toBe(key);
    expect(lines.join("")).toContain("SQLITE_CONSTRAINT_TRIGGER");
    getDb().run(sql`DROP TRIGGER full`);
    expect((await remove(GROUP, 1)).body).toMatchObject({ deleted: 1, files: 0 });
  });

  it("answers 502 at its deadline, and the late removal still clears its row", async () => {
    const { id } = saved(GROUP);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    onRemove(async (_key, real) => {
      await gate;
      await real();
    });
    const { remove } = await start({ waitMs: 50 });

    expect(await remove(GROUP, 1)).toMatchObject({ status: 502, body: { deleted: 0, files: 1 } });
    release();
    await expect.poll(() => keyOf(id, GROUP)).toBeNull();
    expect(ended(id)).toBe("deleted");
  });

  it("answers 502 again on a repeat while the store never answers", async () => {
    const { id, key } = saved(GROUP);
    onRemove(() => new Promise<void>(() => {}));
    const { remove } = await start({ waitMs: 50 });

    for (let i = 0; i < 2; i++) {
      expect(await remove(GROUP, 1)).toMatchObject({ status: 502, body: { deleted: 0, files: 1 } });
    }
    expect(keyOf(id, GROUP)).toBe(key);
  });

  it("deletes nothing and touches neither store nor row when the store is off", async () => {
    const { id, key } = saved(GROUP);
    let calls = 0;
    onRemove(async () => {
      calls++;
    });
    const { remove } = await start(undefined, false);

    expect(await remove(GROUP, 1)).toEqual({
      status: 502,
      body: { id: idOf(GROUP), deleted: 0, files: 1, bytes: 100 },
    });
    expect(calls).toBe(0);
    expect([keyOf(id, GROUP), ended(id)]).toEqual([key, null]);
  });

  it("answers 404 for an unknown chat, 400 for a bad body and 401 without the secret", async () => {
    saved(GROUP);
    const { post } = await start();
    const id = idOf(GROUP);
    const good = { id, files: 1, bytes: 100 };

    expect((await post({ ...good, id: "nothing" })).status).toBe(404);
    for (const bad of [
      "not json",
      {},
      { id, files: 1 },
      { id, bytes: 100 },
      { ...good, id: 7 },
      { ...good, files: "1" },
      { ...good, files: -1 },
      { ...good, bytes: 1.5 },
    ]) {
      expect((await post(bad)).status).toBe(400);
    }
    expect(await post(good, "Bearer wrong")).toEqual({ status: 401, body: null });
    expect(store.objects.size).toBe(1);
  });

  it("answers 500 with an empty object when the database cannot be read", async () => {
    saved(GROUP);
    getDb().run(sql`ALTER TABLE messages RENAME TO elsewhere`);
    const { remove } = await start();

    expect(await remove(GROUP, 1)).toEqual({ status: 500, body: {} });
  });
});
