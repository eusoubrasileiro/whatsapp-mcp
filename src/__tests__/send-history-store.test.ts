import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileSendHistoryStore } from "../send-history-store.ts";

describe("createFileSendHistoryStore", () => {
  let dir: string;
  let file: string;
  const logger = pino({ level: "silent" });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "send-history-"));
    file = path.join(dir, "send-history.json");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("starts empty when the file does not exist yet", () => {
    expect(createFileSendHistoryStore(file, logger).load()).toEqual([]);
  });

  it("round-trips through a brand-new store instance, like a restarted process", () => {
    createFileSendHistoryStore(file, logger).save([1_700_000_000_000, 1_700_000_003_000]);
    expect(createFileSendHistoryStore(file, logger).load()).toEqual([
      1_700_000_000_000, 1_700_000_003_000,
    ]);
  });

  it("reads a corrupt file as empty instead of throwing", () => {
    fs.writeFileSync(file, "{not json");
    expect(createFileSendHistoryStore(file, logger).load()).toEqual([]);
  });

  it("drops entries that are not finite numbers", () => {
    fs.writeFileSync(file, JSON.stringify({ sends: [1, "2", null, 3] }));
    expect(createFileSendHistoryStore(file, logger).load()).toEqual([1, 3]);
  });

  it("reads a file without a sends list as empty", () => {
    fs.writeFileSync(file, JSON.stringify({ other: true }));
    expect(createFileSendHistoryStore(file, logger).load()).toEqual([]);
  });

  it("reads an unreadable path as empty instead of throwing", () => {
    fs.mkdirSync(file);
    expect(createFileSendHistoryStore(file, logger).load()).toEqual([]);
  });

  it("does not throw when the file cannot be written", () => {
    const store = createFileSendHistoryStore(path.join(dir, "missing", "x.json"), logger);
    expect(() => store.save([1])).not.toThrow();
  });
});
