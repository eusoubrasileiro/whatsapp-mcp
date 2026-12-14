import { describe, expect, it } from "vitest";
import { directDownloadUrl } from "../share-links.ts";

const ID = "1AbCdEfGhIjKlMnOp_-q";
const DIRECT = `https://drive.google.com/uc?export=download&id=${ID}`;

describe("directDownloadUrl", () => {
  it.each([
    `https://drive.google.com/file/d/${ID}/view?usp=sharing`,
    `https://drive.google.com/file/d/${ID}/view`,
    `https://drive.google.com/file/d/${ID}/edit`,
    `https://drive.google.com/file/d/${ID}`,
    `https://drive.google.com/file/d/${ID}/`,
    `https://drive.google.com/open?id=${ID}`,
  ])("turns the Drive link %s into its download address", (link) => {
    expect(directDownloadUrl(link)).toBe(DIRECT);
  });

  it("keeps a Drive resource key", () => {
    expect(directDownloadUrl(`https://drive.google.com/file/d/${ID}/view?resourcekey=0-abc`)).toBe(
      `${DIRECT}&resourcekey=0-abc`,
    );
  });

  it.each([
    [
      "https://www.dropbox.com/s/abc123/report.pdf?dl=0",
      "https://www.dropbox.com/s/abc123/report.pdf?dl=1",
    ],
    ["https://dropbox.com/s/abc123/report.pdf", "https://dropbox.com/s/abc123/report.pdf?dl=1"],
    [
      "https://www.dropbox.com/scl/fi/xyz/report.pdf?rlkey=k1&dl=0",
      "https://www.dropbox.com/scl/fi/xyz/report.pdf?rlkey=k1&dl=1",
    ],
    [
      "https://www.dropbox.com/scl/fi/xyz/photo.png?rlkey=k1&raw=1",
      "https://www.dropbox.com/scl/fi/xyz/photo.png?rlkey=k1&dl=1",
    ],
  ])("turns the Dropbox link %s into its download address", (link, direct) => {
    expect(directDownloadUrl(link)).toBe(direct);
  });

  it.each([
    "https://example.com/file/d/abc/view",
    `http://drive.google.com/file/d/${ID}/view`,
    "https://drive.google.com/drive/folders/1AbCdEfGhIjKl",
    "https://drive.google.com/file/d/short/view",
    "https://drive.google.com/open?id=short",
    "https://drive.google.com/open",
    `https://drive.google.com/file/d/${ID}/view/extra`,
    "https://www.dropbox.com/home/report.pdf",
    "https://dl.dropboxusercontent.com/s/abc/report.pdf",
    "not a url",
  ])("leaves %s as it is", (link) => {
    expect(directDownloadUrl(link)).toBe(link);
  });

  it("reads an already direct Drive address the same way", () => {
    expect(directDownloadUrl(`https://drive.google.com/uc?id=${ID}`)).toBe(DIRECT);
  });
});
