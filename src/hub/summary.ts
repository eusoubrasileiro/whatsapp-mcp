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
  const rest = views.filter((v) => !waiting.includes(v) && !down.includes(v));
  const unsaved = rest.filter((v) => (v.facts?.not_saved.failed ?? 0) > 0);
  const full = rest.filter((v) => !unsaved.includes(v) && (v.facts?.not_saved.no_space ?? 0) > 0);
  const needs = [
    ...waiting.map((v) => ({ label: v.label, template: t.summary.waitingQr })),
    ...down.map((v) => ({ label: v.label, template: t.summary.notConnected })),
    ...unsaved.map((v) => ({ label: v.label, template: t.summary.unsaved })),
    ...full.map((v) => ({ label: v.label, template: t.summary.noSpace })),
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
