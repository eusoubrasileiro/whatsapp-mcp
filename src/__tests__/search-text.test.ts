import { describe, expect, it } from "vitest";
import { containsPattern, foldText } from "../search-text.ts";

describe("foldText", () => {
  it("drops accents and case", () => {
    expect(foldText("João Conceição")).toBe("joao conceicao");
    expect(foldText("ÁGUA")).toBe("agua");
  });

  it("keeps null as null and turns other values into text", () => {
    expect(foldText(null)).toBeNull();
    expect(foldText(undefined)).toBeNull();
    expect(foldText(42)).toBe("42");
  });
});

describe("containsPattern", () => {
  it("wraps the query in wildcards", () => {
    expect(containsPattern("ana")).toBe("%ana%");
  });

  it("escapes the query's own wildcards and backslashes", () => {
    expect(containsPattern("50%_off\\")).toBe("%50\\%\\_off\\\\%");
  });
});
