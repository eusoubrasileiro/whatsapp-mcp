/** The top line: one quiet sentence, or what needs a person. The page script has the same rule. */
import type { InstanceView } from "./poller.ts";
import { fill, type Strings } from "./strings.ts";

export interface Summary {
  text: string;
  /** The card to go to, when something needs a person. */
  label: string | null;
}

export function summarize(views: InstanceView[], t: Strings): Summary {
  const waiting = views.filter((v) => v.state === "waiting_qr");
  const down = views.filter((v) => ["down", "disconnected", "mismatch"].includes(v.state));
  const unsaved = views.filter(
    (v) =>
      !waiting.includes(v) &&
      !down.includes(v) &&
      v.facts !== undefined &&
      v.facts.not_saved.gone + v.facts.not_saved.failed + v.facts.not_saved.too_big > 0,
  );
  const needs = [
    ...waiting.map((v) => ({ label: v.label, template: t.summary.waitingQr })),
    ...down.map((v) => ({ label: v.label, template: t.summary.notConnected })),
    ...unsaved.map((v) => ({ label: v.label, template: t.summary.unsaved })),
  ];
  if (needs.length > 0) {
    const [first] = needs;
    const sentence = fill(first.template, { label: first.label });
    const text =
      needs.length > 1 ? fill(t.summary.more, { sentence, n: needs.length - 1 }) : sentence;
    return { text, label: first.label };
  }
  if (views.some((v) => v.state === "starting")) return { text: t.states.starting, label: null };
  const template = views.length === 1 ? t.summary.one : t.summary.many;
  return { text: fill(template, { n: views.length }), label: null };
}
