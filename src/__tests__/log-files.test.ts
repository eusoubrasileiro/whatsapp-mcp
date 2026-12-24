import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_LOG_MAX_BYTES, readLogMaxBytes, rotateIfLarge } from "../log-files.ts";

describe("readLogMaxBytes", () => {
  it.each([
    ["1", 1024 * 1024],
    ["20", 20 * 1024 * 1024],
    [" 1024 ", 1024 * 1024 * 1024],
  ])("reads %j MiB", (raw, bytes) => {
    expect(readLogMaxBytes(raw)).toBe(bytes);
  });

  it.each([undefined, "", "0", "-1", "1025", "20MB", "1.5", "NaN"])(
    "falls back to the default for %j",
    (raw) => {
      expect(readLogMaxBytes(raw)).toBe(DEFAULT_LOG_MAX_BYTES);
    },
  );
});

describe("rotateIfLarge", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "log-files-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("leaves a file under the ceiling in place", () => {
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "x".repeat(10));

    expect(rotateIfLarge(file, 11)).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toHaveLength(10);
  });

  it("moves a file at the ceiling to .1, replacing the older one", () => {
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(`${file}.1`, "older");
    fs.writeFileSync(file, "x".repeat(10));

    expect(rotateIfLarge(file, 10)).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(`${file}.1`, "utf8")).toBe("x".repeat(10));
  });

  it("does nothing for a missing file", () => {
    expect(rotateIfLarge(path.join(dir, "missing.txt"), 1)).toBe(false);
  });
});
