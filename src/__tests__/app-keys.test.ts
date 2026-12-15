import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APP_KEYS_FILE,
  appKeysFile,
  cleanAppName,
  createAppKeys,
  MAX_APP_KEYS,
  MAX_APP_NAME_LENGTH,
} from "../app-keys.ts";

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-keys-"));
  file = path.join(dir, APP_KEYS_FILE);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("app keys", () => {
  it("makes a key that works, lists it without the key, and stores only its hash", () => {
    const keys = createAppKeys({ file, now: () => Date.parse("2026-12-14T12:00:00Z") });
    const made = keys.create("claude.ai");
    expect(made).not.toBeNull();
    const { info, key } = made as NonNullable<typeof made>;

    expect(key).toMatch(/^wak_[A-Za-z0-9_-]{43}$/);
    expect(info).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{12}$/),
      name: "claude.ai",
      created_at: "2026-12-14T12:00:00.000Z",
      last_used_at: null,
    });
    expect(keys.verify(key)).toBe(true);
    expect(keys.list()).toEqual([{ ...info, last_used_at: "2026-12-14T12:00:00.000Z" }]);
    const stored = fs.readFileSync(file, "utf8");
    expect(stored).not.toContain(key);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("refuses anything that is not a key it made", () => {
    const keys = createAppKeys({ file });
    const { key } = keys.create("app") ?? { key: "" };
    expect(keys.verify("")).toBe(false);
    expect(keys.verify(key.slice(0, -1))).toBe(false);
    expect(keys.verify(`${key}x`)).toBe(false);
    expect(keys.verify(key.replace("wak_", "xak_"))).toBe(false);
  });

  it("keeps keys across a restart, and a revoked key stops working at once", () => {
    const first = createAppKeys({ file });
    const a = first.create("a");
    const b = first.create("b");
    const again = createAppKeys({ file });
    expect(again.list().map((k) => k.name)).toEqual(["a", "b"]);
    expect(again.verify(a?.key ?? "")).toBe(true);

    expect(again.revoke(a?.info.id ?? "")).toBe(true);
    expect(again.verify(a?.key ?? "")).toBe(false);
    expect(again.verify(b?.key ?? "")).toBe(true);
    expect(again.revoke(a?.info.id ?? "")).toBe(false);
    expect(createAppKeys({ file }).verify(a?.key ?? "")).toBe(false);
  });

  it("keeps the previous keys in memory and on disk when saving a change fails", () => {
    const keys = createAppKeys({ file });
    const original = keys.create("original");
    if (!original) throw new Error("failed to create test key");

    const blockedTempFile = `${file}.tmp`;
    fs.mkdirSync(blockedTempFile);
    expect(() => keys.create("uncommitted")).toThrow();
    expect(() => keys.revoke(original.info.id)).toThrow();
    expect(keys.list().map(({ name }) => name)).toEqual(["original"]);
    expect(keys.verify(original.key)).toBe(true);
    expect(
      createAppKeys({ file })
        .list()
        .map(({ name }) => name),
    ).toEqual(["original"]);

    fs.rmdirSync(blockedTempFile);
    expect(keys.revoke(original.info.id)).toBe(true);
    expect(createAppKeys({ file }).verify(original.key)).toBe(false);
  });

  it(`holds at most ${MAX_APP_KEYS} keys`, () => {
    const keys = createAppKeys({ file });
    for (let i = 0; i < MAX_APP_KEYS; i++) expect(keys.create(`app ${i}`)).not.toBeNull();
    expect(keys.create("one more")).toBeNull();
  });

  it("treats an unreadable file as no keys, and says so", () => {
    fs.writeFileSync(file, "not json");
    const onUnreadable = vi.fn();
    const keys = createAppKeys({ file, onUnreadable });
    expect(keys.list()).toEqual([]);
    expect(keys.verify("wak_whatever")).toBe(false);
    expect(onUnreadable).toHaveBeenCalled();
  });

  it("writes a key's last use to disk at most every ten minutes", () => {
    const clock = { now: Date.parse("2026-12-14T12:00:00Z") };
    const keys = createAppKeys({ file, now: () => clock.now });
    const { key } = keys.create("app") ?? { key: "" };
    const onDisk = () => createAppKeys({ file }).list()[0].last_used_at;

    keys.verify(key);
    expect(onDisk()).toBe("2026-12-14T12:00:00.000Z");
    clock.now += 10 * 60_000 - 1;
    keys.verify(key);
    expect(onDisk()).toBe("2026-12-14T12:00:00.000Z");
    clock.now += 1;
    keys.verify(key);
    expect(onDisk()).toBe("2026-12-14T12:10:00.000Z");
  });

  it("cleans names: one line, trimmed, capped", () => {
    expect(cleanAppName("  Codex\non\tmy laptop  ")).toBe("Codex on my laptop");
    expect(cleanAppName("x".repeat(200))).toHaveLength(MAX_APP_NAME_LENGTH);
    expect(cleanAppName("   ")).toBe("");
  });

  it("lives in the data directory", () => {
    expect(appKeysFile({ WHATSAPP_MCP_DATA_DIR: "/data" })).toBe(path.join("/data", APP_KEYS_FILE));
  });
});
