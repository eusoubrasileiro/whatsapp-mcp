import { describe, expect, it } from "vitest";
import { isBearerOf } from "../bearer.ts";

const SECRET = "s".repeat(32);

describe("isBearerOf", () => {
  it("accepts exactly Bearer and the secret", () => {
    expect(isBearerOf(`Bearer ${SECRET}`, SECRET)).toBe(true);
  });

  it.each([
    ["no header", undefined],
    ["an empty header", ""],
    ["the scheme alone", "Bearer "],
    ["no scheme", SECRET],
    ["another scheme", `Basic ${SECRET}`],
    ["a lower-case scheme", `bearer ${SECRET}`],
    ["a wrong secret of the same length", `Bearer ${"t".repeat(32)}`],
    ["the start of the secret", `Bearer ${SECRET.slice(0, -1)}`],
    ["the secret and more", `Bearer ${SECRET}x`],
    ["the secret and a space", `Bearer ${SECRET} `],
  ])("refuses %s", (_name, header) => {
    expect(isBearerOf(header, SECRET)).toBe(false);
  });

  it("never matches an empty secret, even with nothing after the scheme", () => {
    expect(isBearerOf("Bearer ", "")).toBe(false);
    expect(isBearerOf("Bearer x", "")).toBe(false);
  });
});
