/** A card's three facts about media, written as people read them, in the page's language. */
import type { MediaFacts } from "./media-client.ts";
import { fill, type Strings } from "./strings.ts";

const UNITS = ["B", "KB", "MB", "GB", "TB"];

/** "900 B", "1.5 GB" ("1,5 GB" in Portuguese). The page's media script has the same rule. */
function formatBytes(bytes: number, t: Strings): string {
  let value = bytes;
  let unit = 0;
  while (value >= 999.95 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const number = new Intl.NumberFormat(t.htmlLang, { maximumFractionDigits: 1 }).format(value);
  return `${number} ${UNITS[unit]}`;
}

function formatFiles(files: number, t: Strings): string {
  const n = new Intl.NumberFormat(t.htmlLang).format(files);
  return fill(files === 1 ? t.facts.file : t.facts.files, { n });
}

/** "12 min", "40 h", "1 h 5 min". */
function formatSpoken(seconds: number, t: Strings): string {
  const minutes = Math.floor(seconds / 60);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return fill(t.durations.minutes, { n: m });
  return m === 0 ? fill(t.facts.hours, { h }) : fill(t.durations.hoursMinutes, { h, m });
}

export interface FactsView {
  saved: string;
  /** `null` when nothing is missing. */
  not_saved: string | null;
  /** `null` when transcription is off. */
  transcribed: string | null;
  /** How many files failed to save: the only missing ones a person can do something about. */
  unsaved: number;
  /** How many wait for disk space, which a person can free. */
  no_space: number;
}

export function factsView(facts: MediaFacts, t: Strings): FactsView {
  const { saved, not_saved: missing, transcription } = facts;
  const explained = missing.gone + missing.failed + missing.too_big + missing.no_space;
  const reasons = (
    [
      [missing.too_big, t.facts.tooBig],
      [missing.gone, t.facts.gone],
      [missing.failed, t.facts.failed],
      [missing.no_space, t.facts.noSpace],
      [missing.files - explained, t.facts.waiting],
    ] as const
  )
    .filter(([n]) => n > 0)
    .map(([n, reason]) => fill(reason, { n }));
  const spoken = formatSpoken(transcription.seconds, t);
  return {
    saved: `${formatBytes(saved.bytes, t)} · ${formatFiles(saved.files, t)}`,
    not_saved:
      missing.files > 0
        ? [formatFiles(missing.files, t), reasons.join(", ")].filter(Boolean).join(": ")
        : null,
    transcribed: !transcription.enabled
      ? null
      : transcription.max_seconds > 0
        ? fill(t.facts.ofLimit, {
            used: spoken,
            limit: formatSpoken(transcription.max_seconds, t),
          })
        : spoken,
    unsaved: missing.failed,
    no_space: missing.no_space,
  };
}
