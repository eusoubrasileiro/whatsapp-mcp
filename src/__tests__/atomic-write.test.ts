import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFileAtomic } from "../atomic-write.ts";

describe("writeFileAtomic", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-write-"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("replaces the file whole and leaves no temp file behind", () => {
    const file = path.join(dir, "state.json");
    fs.writeFileSync(file, '{"old":true}');

    writeFileAtomic(file, '{"new":true}');

    expect(fs.readFileSync(file, "utf8")).toBe('{"new":true}');
    expect(fs.readdirSync(dir)).toEqual(["state.json"]);
  });

  it("syncs the data before renaming it into place", () => {
    const file = path.join(dir, "state.json");
    const order: string[] = [];
    const fsync = vi.spyOn(fs, "fsyncSync").mockImplementation(() => void order.push("fsync"));
    const rename = vi.spyOn(fs, "renameSync");
    rename.mockImplementation((from, to) => {
      order.push("rename");
      rename.mockRestore();
      fs.renameSync(from, to);
    });

    writeFileAtomic(file, "x");

    expect(fsync).toHaveBeenCalled();
    expect(order.slice(0, 2)).toEqual(["fsync", "rename"]);
  });

  it("gives the file the requested mode", () => {
    const file = path.join(dir, "secret.json");

    writeFileAtomic(file, "{}", 0o600);

    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("throws when the folder is gone", () => {
    expect(() => writeFileAtomic(path.join(dir, "missing", "f.json"), "{}")).toThrow();
  });
});
