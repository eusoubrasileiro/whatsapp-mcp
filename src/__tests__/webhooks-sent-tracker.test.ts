import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";

import {
  markSentByUs,
  resetSentTracker,
  useSentTrackerFile,
  wasSentByUs,
} from "../webhooks/sent-tracker.ts";

afterEach(() => resetSentTracker());

describe("sent-tracker (webhook loop guard)", () => {
  it("recognises an id we marked as sent", () => {
    expect(wasSentByUs("A")).toBe(false);
    markSentByUs("A");
    expect(wasSentByUs("A")).toBe(true);
  });

  it("ignores null/undefined/empty ids", () => {
    markSentByUs(null);
    markSentByUs(undefined);
    markSentByUs("");
    expect(wasSentByUs(null)).toBe(false);
    expect(wasSentByUs("")).toBe(false);
  });

  it("evicts oldest ids past the cap but keeps recent ones", () => {
    for (let i = 0; i < 1005; i++) markSentByUs(`m${i}`);
    expect(wasSentByUs("m0")).toBe(false); // evicted
    expect(wasSentByUs("m4")).toBe(false); // evicted
    expect(wasSentByUs("m1004")).toBe(true); // recent
  });
});

describe("sent-tracker file (survives a restart)", () => {
  const logger = pino({ level: "silent" });
  let dir = "";

  const fresh = () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sent-tracker-"));
    return path.join(dir, "sent-by-us.txt");
  };

  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("remembers ids sent before a restart", () => {
    const file = fresh();
    useSentTrackerFile(file, logger);
    markSentByUs("A");
    markSentByUs("B");

    resetSentTracker(); // the process restarts
    useSentTrackerFile(file, logger);
    expect(wasSentByUs("A")).toBe(true);
    expect(wasSentByUs("B")).toBe(true);
    expect(wasSentByUs("C")).toBe(false);
  });

  it("keeps the file bounded and still remembers the newest ids", () => {
    const file = fresh();
    useSentTrackerFile(file, logger);
    for (let i = 0; i < 2500; i++) markSentByUs(`m${i}`);
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    expect(lines.length).toBeLessThanOrEqual(2000);

    resetSentTracker();
    useSentTrackerFile(file, logger);
    expect(wasSentByUs("m2499")).toBe(true);
    expect(wasSentByUs("m0")).toBe(false);
  });

  it("starts empty when the file is unreadable, and never throws on a failed write", () => {
    const file = fresh();
    fs.mkdirSync(file);
    expect(() => useSentTrackerFile(file, logger)).not.toThrow();
    expect(() => markSentByUs("A")).not.toThrow();
    expect(wasSentByUs("A")).toBe(true);
  });
});
