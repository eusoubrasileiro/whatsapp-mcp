import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MEDIA_LINK_TTL_S,
  mediaLinkSecret,
  readMediaLinkTtlS,
  resetMediaLinkSecret,
  signMediaKey,
  verifyMediaLink,
} from "../media-link.ts";

const KEY = "t/default/5500000000000@s.whatsapp.net/ABC123.jpg";
const SECRET = Buffer.alloc(32, 7);
const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);

describe("media links", () => {
  afterEach(() => resetMediaLinkSecret());

  it("verifies a link it signed until the expiry, and not at or after it", () => {
    const { exp, sig } = signMediaKey(KEY, { nowMs: NOW, ttlS: 60, secret: SECRET });

    expect(exp).toBe(NOW / 1000 + 60);
    const at = (ms: number) =>
      verifyMediaLink(KEY, String(exp), sig, { nowMs: ms, secret: SECRET });
    expect(at(NOW)).toBe(true);
    expect(at(NOW + 59_999)).toBe(true);
    expect(at(NOW + 60_000)).toBe(false);
  });

  it("refuses the signature on another key, another expiry or another secret", () => {
    const { exp, sig } = signMediaKey(KEY, { nowMs: NOW, ttlS: 60, secret: SECRET });
    const opts = { nowMs: NOW, secret: SECRET };

    expect(verifyMediaLink(`${KEY}x`, String(exp), sig, opts)).toBe(false);
    expect(verifyMediaLink(KEY, String(exp + 1), sig, opts)).toBe(false);
    expect(
      verifyMediaLink(KEY, String(exp), sig, { nowMs: NOW, secret: Buffer.alloc(32, 8) }),
    ).toBe(false);
  });

  it("refuses a missing, malformed or truncated exp or sig", () => {
    const { exp, sig } = signMediaKey(KEY, { nowMs: NOW, ttlS: 60, secret: SECRET });
    const opts = { nowMs: NOW, secret: SECRET };

    expect(verifyMediaLink(KEY, null, sig, opts)).toBe(false);
    expect(verifyMediaLink(KEY, String(exp), null, opts)).toBe(false);
    expect(verifyMediaLink(KEY, "1e12", sig, opts)).toBe(false);
    expect(verifyMediaLink(KEY, `${exp}.0`, sig, opts)).toBe(false);
    expect(verifyMediaLink(KEY, String(exp), sig.slice(0, -2), opts)).toBe(false);
    expect(verifyMediaLink(KEY, String(exp), "", opts)).toBe(false);
  });

  it("reads MEDIA_LINK_TTL_S only as a whole number from 1 s to a week", () => {
    expect(readMediaLinkTtlS({})).toBe(DEFAULT_MEDIA_LINK_TTL_S);
    expect(readMediaLinkTtlS({ MEDIA_LINK_TTL_S: "120" })).toBe(120);
    expect(readMediaLinkTtlS({ MEDIA_LINK_TTL_S: "0" })).toBe(DEFAULT_MEDIA_LINK_TTL_S);
    expect(readMediaLinkTtlS({ MEDIA_LINK_TTL_S: "1h" })).toBe(DEFAULT_MEDIA_LINK_TTL_S);
    expect(readMediaLinkTtlS({ MEDIA_LINK_TTL_S: "604801" })).toBe(DEFAULT_MEDIA_LINK_TTL_S);
  });

  it("uses MEDIA_LINK_SECRET when it is long enough, else derives one from MCP_AUTH_TOKEN", () => {
    const explicit = "s".repeat(32);
    expect(mediaLinkSecret({ MEDIA_LINK_SECRET: explicit }).toString()).toBe(explicit);
    resetMediaLinkSecret();

    const derived = mediaLinkSecret({ MEDIA_LINK_SECRET: "short", MCP_AUTH_TOKEN: "token-a" });
    expect(derived.toString()).not.toContain("token-a");
    resetMediaLinkSecret();
    expect(mediaLinkSecret({ MCP_AUTH_TOKEN: "token-a" }).equals(derived)).toBe(true);
    resetMediaLinkSecret();
    expect(mediaLinkSecret({ MCP_AUTH_TOKEN: "token-b" }).equals(derived)).toBe(false);
  });

  it("makes a random secret per process when nothing is configured", () => {
    const a = mediaLinkSecret({});
    resetMediaLinkSecret();
    const b = mediaLinkSecret({});

    expect(a.length).toBe(32);
    expect(a.equals(b)).toBe(false);
  });
});
