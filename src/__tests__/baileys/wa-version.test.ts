import { describe, expect, it, vi } from "vitest";
import {
  type GetText,
  parseClientRevision,
  parseWaVersion,
  resolveWaVersion,
} from "../../baileys/wa-version.ts";

const fallback = vi.fn().mockResolvedValue({ version: [2, 3000, 1] });
const okGet = (body: string) => vi.fn<GetText>().mockResolvedValue({ status: 200, body });

describe("parseWaVersion", () => {
  it("reads a dotted version", () => {
    expect(parseWaVersion("2.3000.1056616254")).toEqual([2, 3000, 1056616254]);
  });
  it("rejects malformed values", () => {
    expect(parseWaVersion("2.3000")).toBeNull();
    expect(parseWaVersion("2.x.3")).toBeNull();
    expect(parseWaVersion(undefined)).toBeNull();
  });
});

describe("parseClientRevision", () => {
  it("finds the escaped key in sw.js", () => {
    expect(parseClientRevision('..."client_revision\\":1056616254,...')).toBe(1056616254);
  });
  it("finds the plain key", () => {
    expect(parseClientRevision('{"client_revision":42}')).toBe(42);
  });
  it("returns null when absent", () => {
    expect(parseClientRevision("nothing here")).toBeNull();
  });
});

describe("resolveWaVersion", () => {
  it("prefers WA_VERSION", async () => {
    const getText = okGet('"client_revision":5');
    const r = await resolveWaVersion({ env: { WA_VERSION: "2.3000.9" }, getText, fallback });
    expect(r).toEqual({ version: [2, 3000, 9], source: "env" });
    expect(getText).not.toHaveBeenCalled();
  });

  it("uses the live revision from WhatsApp Web", async () => {
    const getText = okGet('"client_revision":77');
    const r = await resolveWaVersion({ env: {}, getText, fallback });
    expect(r).toEqual({ version: [2, 3000, 77], source: "live" });
  });

  it("asks for sw.js as a page navigation (WhatsApp answers 400 otherwise)", async () => {
    const getText = okGet('"client_revision":77');
    await resolveWaVersion({ env: {}, getText, fallback });
    const [url, headers] = getText.mock.calls[0];
    expect(url).toBe("https://web.whatsapp.com/sw.js");
    expect(headers["sec-fetch-mode"]).toBe("navigate");
  });

  it("ignores a malformed WA_VERSION", async () => {
    const r = await resolveWaVersion({
      env: { WA_VERSION: "latest" },
      getText: okGet('"client_revision":77'),
      fallback,
    });
    expect(r.source).toBe("live");
  });

  it("falls back when the request fails", async () => {
    const getText = vi.fn<GetText>().mockRejectedValue(new Error("offline"));
    const warn = vi.fn();
    const r = await resolveWaVersion({ env: {}, getText, fallback, warn });
    expect(r).toEqual({ version: [2, 3000, 1], source: "fallback" });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("offline"));
  });

  it("falls back when the page has no revision", async () => {
    const r = await resolveWaVersion({ env: {}, getText: okGet("<html/>"), fallback });
    expect(r.source).toBe("fallback");
  });

  it("falls back on a non-2xx response and says which", async () => {
    const getText = vi.fn<GetText>().mockResolvedValue({ status: 400, body: "" });
    const warn = vi.fn();
    const r = await resolveWaVersion({ env: {}, getText, fallback, warn });
    expect(r.source).toBe("fallback");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("400"));
  });
});
