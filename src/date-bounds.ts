/**
 * Turns the dates agents pass to the message tools into exact UTC instants.
 *
 * Message timestamps are stored as `toISOString()` text and compared as text, so a bound
 * must be in that same form: `2025-01-31` or `2025-01-31T10:00:00-03:00` compared as raw
 * text gives the wrong rows. Dates without a time are read in the number's time zone
 * (`MESSAGES_TIME_ZONE`, else the process zone), not UTC.
 */

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `MESSAGES_TIME_ZONE` when it names a real IANA zone, else the process's own zone. */
export function readMessagesTimeZone(raw: string | undefined = process.env.MESSAGES_TIME_ZONE) {
  const zone = raw?.trim();
  if (zone) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: zone });
      return zone;
    } catch {
      // fall through to the process zone
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** Milliseconds `timeZone` is ahead of UTC at instant `ms` (negative west of Greenwich). */
function zoneOffsetMs(ms: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return wall - Math.floor(ms / 1000) * 1000;
}

/** The instant a wall-clock time (given as UTC fields of `wallMs`) happens in `timeZone`. */
function wallToInstant(wallMs: number, timeZone: string): number {
  const guess = wallMs - zoneOffsetMs(wallMs, timeZone);
  // A daylight-saving change between the guess and the answer moves the offset once.
  return wallMs - zoneOffsetMs(guess, timeZone);
}

/** The instant a calendar day (`YYYY-MM-DD`) starts in `timeZone`. */
export function startOfDay(day: string, timeZone: string): Date {
  const m = DATE_ONLY.exec(day);
  if (!m) throw new Error(`Not a calendar date: ${day}`);
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(wallToInstant(wall, timeZone));
}

/** Today's calendar date (`YYYY-MM-DD`) in `timeZone`. */
export function todayIn(timeZone: string, now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?$/;
const HAS_ZONE = /(Z|[+-]\d{2}:?\d{2})$/i;

/**
 * A `from_date` / `to_date` argument as a UTC ISO bound for `timestamp >= from` and
 * `timestamp < to`. A date without a time covers the whole day in `timeZone`: as `from` it
 * is that day's start, as `to` the next day's start, so `to_date: "2025-01-31"` includes the
 * 31st. A time with an offset (or `Z`) is taken as given; a time without one is read in
 * `timeZone`. Returns null for a missing bound; throws on text that is not a date.
 */
export function toUtcBound(
  value: string | null | undefined,
  side: "from" | "to",
  timeZone: string,
): string | null {
  const text = value?.trim();
  if (!text) return null;

  const day = DATE_ONLY.exec(text);
  if (day) {
    const [y, mo, d] = [Number(day[1]), Number(day[2]), Number(day[3])];
    const wall = Date.UTC(y, mo - 1, side === "to" ? d + 1 : d);
    if (!isRealDate(y, mo, d)) throw new Error(`Not a valid date: ${text}`);
    return new Date(wallToInstant(wall, timeZone)).toISOString();
  }

  if (HAS_ZONE.test(text) && /^\d{4}-\d{2}-\d{2}T/.test(text)) {
    const ms = Date.parse(text);
    if (!Number.isNaN(ms)) return new Date(ms).toISOString();
  }

  const t = DATE_TIME.exec(text);
  if (t) {
    const [y, mo, d] = [Number(t[1]), Number(t[2]), Number(t[3])];
    const [h, mi, sec] = [Number(t[4]), Number(t[5]), Number(t[6] ?? 0)];
    const msPart = Number((t[7] ?? "0").padEnd(3, "0"));
    if (isRealDate(y, mo, d) && h < 24 && mi < 60 && sec < 60) {
      const wall = Date.UTC(y, mo - 1, d, h, mi, sec, msPart);
      return new Date(wallToInstant(wall, timeZone)).toISOString();
    }
  }

  throw new Error(
    `Not a valid date: ${text}. Use YYYY-MM-DD, or YYYY-MM-DDTHH:MM with an optional offset.`,
  );
}

function isRealDate(y: number, mo: number, d: number): boolean {
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}
