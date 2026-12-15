import { describe, expect, it } from "vitest";
import { createUploadLinkStore, resolveUploadLink, uploadLinkToken } from "../upload-links.ts";

const T1 = "a".repeat(43);
const T2 = "b".repeat(43);
const T3 = "c".repeat(43);
const FILE = {
  url: "https://media.example.com/t/x/uploads/1.pdf",
  mimetype: "application/pdf",
  size: 9,
};
const BASE = "https://wa.example.com/empresa/upload";

function store(opts: { now?: () => number; max?: number } = {}) {
  const tokens = [T1, T2, T3];
  return createUploadLinkStore({
    ttlMs: 1000,
    keepMs: 5000,
    generateToken: () => tokens.shift() ?? "z".repeat(43),
    ...opts,
  });
}

describe("upload link store", () => {
  it("issues a link that is open until it expires", () => {
    let now = 0;
    const s = store({ now: () => now });
    const link = s.issue();
    expect(link).toEqual({ token: T1, expiresAt: 1000 });
    expect(s.stateOf(T1)).toEqual({ state: "open" });
    now = 999;
    expect(s.stateOf(T1)).toEqual({ state: "open" });
    now = 1000;
    expect(s.stateOf(T1)).toEqual({ state: "unknown" });
    expect(s.take(T1)).toBe(false);
  });

  it("takes a link once, and opens it again when the upload fails", () => {
    const s = store();
    s.issue();
    expect(s.take(T1)).toBe(true);
    expect(s.take(T1)).toBe(false);
    s.release(T1);
    expect(s.take(T1)).toBe(true);
  });

  it("keeps the uploaded file for keepMs after the upload, and takes no second upload", () => {
    let now = 0;
    const s = store({ now: () => now });
    s.issue();
    now = 900;
    s.take(T1);
    s.complete(T1, FILE);
    expect(s.take(T1)).toBe(false);
    s.release(T1);
    expect(s.stateOf(T1)).toEqual({ state: "uploaded", file: FILE });
    now = 5899;
    expect(s.stateOf(T1)).toEqual({ state: "uploaded", file: FILE });
    now = 5900;
    expect(s.stateOf(T1)).toEqual({ state: "unknown" });
  });

  it("completes only a link that was taken", () => {
    const s = store();
    s.issue();
    s.complete(T1, FILE);
    expect(s.stateOf(T1)).toEqual({ state: "open" });
    s.complete(T2, FILE);
    expect(s.stateOf(T2)).toEqual({ state: "unknown" });
    s.release(T2);
    expect(s.stateOf(T2)).toEqual({ state: "unknown" });
  });

  it("drops the oldest link past max", () => {
    const s = store({ max: 2 });
    s.issue();
    s.issue();
    s.issue();
    expect(s.stateOf(T1)).toEqual({ state: "unknown" });
    expect(s.stateOf(T2)).toEqual({ state: "open" });
    expect(s.stateOf(T3)).toEqual({ state: "open" });
  });

  it("makes random 43-character tokens by default", () => {
    const s = createUploadLinkStore();
    const a = s.issue();
    const b = s.issue();
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.token).not.toBe(b.token);
    expect(a.expiresAt - Date.now()).toBeGreaterThan(29 * 60_000);
  });
});

describe("uploadLinkToken", () => {
  it("reads the token of an upload link, absolute or relative", () => {
    expect(uploadLinkToken(`${BASE}?t=${T1}`)).toBe(T1);
    expect(uploadLinkToken(`/upload?t=${T1}`)).toBe(T1);
  });

  it("is null for anything else", () => {
    expect(uploadLinkToken("/upload")).toBeNull();
    expect(uploadLinkToken(`/uploads?t=${T1}`)).toBeNull();
    expect(uploadLinkToken(`/upload?t=${T1}x`)).toBeNull();
    expect(uploadLinkToken("/upload?t=short")).toBeNull();
    expect(uploadLinkToken(`/upload?t=${"!".repeat(43)}`)).toBeNull();
    expect(uploadLinkToken("http://[bad")).toBeNull();
  });
});

describe("resolveUploadLink", () => {
  it("sends the uploaded file for a used link", () => {
    const s = store();
    s.issue();
    s.take(T1);
    s.complete(T1, FILE);
    expect(resolveUploadLink(`${BASE}?t=${T1}`, BASE, s)).toBe(FILE.url);
  });

  it("refuses a link nothing was uploaded to yet", () => {
    const s = store();
    s.issue();
    expect(() => resolveUploadLink(`${BASE}?t=${T1}`, BASE, s)).toThrow(
      /nothing has been uploaded/,
    );
  });

  it("refuses a link this server does not hold", () => {
    expect(() => resolveUploadLink(`${BASE}?t=${T1}`, BASE, store())).toThrow(
      /expired or was already replaced/,
    );
  });

  it("leaves any other file_path alone", () => {
    const s = store();
    const elsewhere = `https://other.example.com/empresa/upload?t=${T1}`;
    expect(resolveUploadLink(elsewhere, BASE, s)).toBe(elsewhere);
    expect(resolveUploadLink(`${BASE}?t=${T1}`, null, s)).toBe(`${BASE}?t=${T1}`);
    expect(resolveUploadLink(`${BASE}?x=1`, BASE, s)).toBe(`${BASE}?x=1`);
    expect(resolveUploadLink("/srv/outbox/a.pdf", BASE, s)).toBe("/srv/outbox/a.pdf");
    expect(resolveUploadLink("data:image/png;base64,AA", BASE, s)).toBe("data:image/png;base64,AA");
    expect(resolveUploadLink(`${BASE}?t=${T1}`, "not a url", s)).toBe(`${BASE}?t=${T1}`);
  });
});
