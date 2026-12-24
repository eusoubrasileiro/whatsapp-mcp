import { describe, expect, it } from "vitest";
import { readMessagesTimeZone, startOfDay, todayIn, toUtcBound } from "../date-bounds.ts";

const SP = "America/Sao_Paulo";

describe("toUtcBound", () => {
  it("reads a date-only from_date as the start of that day in the zone", () => {
    expect(toUtcBound("2025-01-31", "from", SP)).toBe("2025-01-31T03:00:00.000Z");
  });

  it("reads a date-only to_date as the start of the next day, so the day is included", () => {
    expect(toUtcBound("2025-01-31", "to", SP)).toBe("2025-02-01T03:00:00.000Z");
    expect(toUtcBound("2025-12-31", "to", SP)).toBe("2026-01-01T03:00:00.000Z");
  });

  it("converts a time with an offset or Z to UTC", () => {
    expect(toUtcBound("2025-01-31T10:00:00-03:00", "from", SP)).toBe("2025-01-31T13:00:00.000Z");
    expect(toUtcBound("2025-01-31T10:00:00Z", "to", SP)).toBe("2025-01-31T10:00:00.000Z");
  });

  it("reads a time without an offset in the zone", () => {
    expect(toUtcBound("2025-01-31T10:00", "from", SP)).toBe("2025-01-31T13:00:00.000Z");
    expect(toUtcBound("2025-01-31T10:00:30.5", "from", "UTC")).toBe("2025-01-31T10:00:30.500Z");
  });

  it.each([undefined, null, "", "  "])("returns null for a missing bound (%j)", (value) => {
    expect(toUtcBound(value, "from", SP)).toBeNull();
  });

  it.each(["yesterday", "2025-1-5", "2025-02-30", "2025-01-31T25:00", "31/01/2025"])(
    "refuses %j instead of comparing it as text",
    (value) => {
      expect(() => toUtcBound(value, "from", SP)).toThrow(/Not a valid date/);
    },
  );
});

describe("startOfDay", () => {
  it("follows daylight-saving changes", () => {
    expect(startOfDay("2026-03-29", "Europe/London").toISOString()).toBe(
      "2026-03-29T00:00:00.000Z",
    );
    expect(startOfDay("2026-10-25", "Europe/London").toISOString()).toBe(
      "2026-10-24T23:00:00.000Z",
    );
  });
});

describe("todayIn", () => {
  it("gives the date where the number is, not in UTC", () => {
    const lateEveningInBrazil = new Date("2026-12-15T01:30:00Z");
    expect(todayIn(SP, lateEveningInBrazil)).toBe("2026-12-14");
    expect(todayIn("UTC", lateEveningInBrazil)).toBe("2026-12-15");
  });
});

describe("readMessagesTimeZone", () => {
  it("uses a valid IANA name", () => {
    expect(readMessagesTimeZone(" America/Sao_Paulo ")).toBe(SP);
  });

  it.each([undefined, "", "Nowhere/Town"])("falls back to the process zone for %j", (raw) => {
    expect(readMessagesTimeZone(raw)).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });
});
