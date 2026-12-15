import { beforeEach, describe, expect, it, vi } from "vitest";

const outbound = vi.hoisted(() => ({
  calls: [] as string[],
  response: {
    status: 200,
    headers: {} as Record<string, string>,
    body: Buffer.alloc(0),
  },
}));

vi.mock("../outbound-http.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../outbound-http.ts")>();
  return {
    ...actual,
    outboundRequest: vi.fn(async (url: string) => {
      outbound.calls.push(url);
      return outbound.response;
    }),
  };
});

import { fileNameFromDisposition, resolveMediaInput } from "../media-input.ts";

const ID = "1AbCdEfGhIjKlMnOp_-q";
const SHARED = `https://drive.google.com/file/d/${ID}/view?usp=sharing`;
const PDF = Buffer.from("%PDF-1.7\n%âãÏÓ\n1 0 obj\n", "latin1");
const noLocal = { root: "/nonexistent", protectedDirs: [] };

describe("send_file with a Drive or Dropbox share link", () => {
  beforeEach(() => {
    outbound.calls.length = 0;
    outbound.response = { status: 200, headers: {}, body: PDF };
  });

  it("fetches the file the link shares, named as the download names it", async () => {
    outbound.response.headers = {
      "content-type": "application/pdf",
      "content-disposition": 'attachment; filename="Proposta AmiticIA.pdf"',
    };
    const media = await resolveMediaInput(SHARED, noLocal);
    expect(outbound.calls).toEqual([`https://drive.google.com/uc?export=download&id=${ID}`]);
    expect(media.mimetype).toBe("application/pdf");
    expect(media.fileName).toBe("Proposta AmiticIA.pdf");
  });

  it("says how to share it when the link answers with a web page", async () => {
    outbound.response = {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
      body: Buffer.from("<!doctype html><html><body>Sign in</body></html>"),
    };
    await expect(resolveMediaInput(SHARED, noLocal)).rejects.toThrow(
      `send_file: ${SHARED} answered with a web page, not the file. Share it so that anyone with the link can view it, or upload the file instead.`,
    );
  });

  it("still sends a web page from a link it did not rewrite", async () => {
    outbound.response = {
      status: 200,
      headers: { "content-type": "text/html" },
      body: Buffer.from("<html></html>"),
    };
    const media = await resolveMediaInput("https://example.com/page.html", noLocal);
    expect(outbound.calls).toEqual(["https://example.com/page.html"]);
    expect(media.mimetype).toBe("text/html");
    expect(media.fileName).toBe("page.html");
  });

  it("names the error after the link it was given, not the rewritten one", async () => {
    outbound.response = { status: 404, headers: {}, body: Buffer.alloc(0) };
    await expect(resolveMediaInput(SHARED, noLocal)).rejects.toThrow(
      `send_file: fetch ${SHARED} returned HTTP 404`,
    );
  });
});

describe("fileNameFromDisposition", () => {
  it.each([
    [undefined, null],
    ["", null],
    ["inline", null],
    ['attachment; filename="report.pdf"', "report.pdf"],
    ["attachment; filename=report.pdf", "report.pdf"],
    ["attachment; filename=report.pdf; size=3", "report.pdf"],
    [`attachment; filename="x.pdf"; filename*=UTF-8''Relat%C3%B3rio.pdf`, "Relatório.pdf"],
    [`attachment; filename*=utf-8''bad%E0%A4%A`, null],
    [`attachment; filename*=UTF-8''bad%E0%A4%A; filename="ok.pdf"`, "ok.pdf"],
    ['attachment; filename="../../etc/passwd"', "passwd"],
    ['attachment; filename="..\\\\secret.txt"', "secret.txt"],
    ['attachment; filename=".."', null],
    ['attachment; filename="  "', null],
  ])("reads %s as %s", (header, name) => {
    expect(fileNameFromDisposition(header)).toBe(name);
  });
});
