import { describe, expect, it } from "vitest";
import {
  assertMediaDownloadSize,
  DEFAULT_MEDIA_DOWNLOAD_MAX_BYTES,
  readMediaDownloadMaxBytes,
} from "../media-download-limit.ts";

const MIB = 1024 * 1024;

describe("readMediaDownloadMaxBytes", () => {
  it.each([
    ["1", MIB],
    ["250", 250 * MIB],
    [" 2048 ", 2048 * MIB],
  ])("reads %j MiB", (raw, bytes) => {
    expect(readMediaDownloadMaxBytes(raw)).toBe(bytes);
  });

  it.each([undefined, "", "0", "2049", "-5", "1.5", "100MB"])(
    "falls back to 100 MiB for %j",
    (raw) => {
      expect(readMediaDownloadMaxBytes(raw)).toBe(DEFAULT_MEDIA_DOWNLOAD_MAX_BYTES);
    },
  );
});

describe("assertMediaDownloadSize", () => {
  it("lets a file at the limit through", () => {
    expect(() => assertMediaDownloadSize("m1", 10 * MIB, 10 * MIB)).not.toThrow();
  });

  it.each([null, undefined, 0])("lets an unknown size (%j) through", (size) => {
    expect(() => assertMediaDownloadSize("m1", size, MIB)).not.toThrow();
  });

  it("names the message, its size and the limit when it refuses", () => {
    expect(() => assertMediaDownloadSize("m1", 1.5 * 1024 * MIB, 100 * MIB)).toThrow(
      "Media for message m1 is 1536.0 MiB, above the 100 MiB download limit (MEDIA_DOWNLOAD_MAX_MB).",
    );
  });
});
