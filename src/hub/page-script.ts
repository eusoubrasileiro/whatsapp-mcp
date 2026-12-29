/** The page's own browser scripts, sent inline under the response's nonce. Plain ES5. */
import type { Strings } from "./strings.ts";

/** How often the page asks `/_hub/status.json` for the current picture. */
export const PAGE_POLL_INTERVAL_MS = 2000;

/** Copies a snippet when its button is pressed. Plain ES5; needs `T.connect` in scope. */
const COPY_HANDLER = `function say(button, text) {
  button.textContent = text;
  clearTimeout(button.resetTimer);
  button.resetTimer = setTimeout(function () { button.textContent = T.connect.copy; }, 2000);
}
function selectText(node) {
  var range = document.createRange();
  range.selectNodeContents(node);
  var selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
}
document.addEventListener("click", function (event) {
  var button = event.target && event.target.closest ? event.target.closest("[data-copy]") : null;
  var source = button && document.getElementById(button.getAttribute("data-copy"));
  if (!source) return;
  var fallback = function () { selectText(source); say(button, T.connect.selected); };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(source.textContent).then(function () { say(button, T.connect.copied); }, fallback);
  } else {
    fallback();
  }
});`;

/** The copy buttons alone, for a page that does not poll. */
export function copyScript(t: Strings): string {
  const words = JSON.stringify({
    connect: { copy: t.connect.copy, copied: t.connect.copied, selected: t.connect.selected },
  }).replace(/</g, "\\u003c");
  return `(function () {
var T = ${words};
${COPY_HANDLER}
})();`;
}

/** The page's own script: patches the cards from `/_hub/status.json`. Plain ES5, no dependencies. */
export function clientScript(t: Strings): string {
  const words = JSON.stringify({
    states: t.states,
    durations: t.durations,
    numberEnding: t.numberEnding,
    summary: t.summary,
    scan: t.scan,
    connect: { copy: t.connect.copy, copied: t.connect.copied, selected: t.connect.selected },
  }).replace(/</g, "\\u003c");
  return `(function () {
var T = ${words};
var INTERVAL = ${PAGE_POLL_INTERVAL_MS};
var cards = {};
document.querySelectorAll(".card").forEach(function (c) { cards[c.dataset.label] = c; });
function fill(tpl, v) { return tpl.replace(/\\{(\\w+)\\}/g, function (m, k) { return k in v ? v[k] : m; }); }
function duration(s) {
  if (s < 60) return T.durations.lessThanMinute;
  var m = Math.floor(s / 60);
  if (m < 60) return fill(T.durations.minutes, { n: m });
  return fill(T.durations.hoursMinutes, { h: Math.floor(m / 60), m: m % 60 });
}
function stateText(v) {
  return v.state === "down" ? fill(T.states.down, { duration: duration(v.down_for_s || 0) }) : T.states[v.state];
}
function part(card, role) { return card.querySelector('[data-role="' + role + '"]'); }
function patch(card, v) {
  card.dataset.state = v.state;
  part(card, "state-text").textContent = stateText(v);
  var desc = part(card, "desc");
  desc.textContent = v.description || "";
  desc.hidden = !v.description;
  var digits = part(card, "digits");
  digits.textContent = v.phone_last4 ? fill(T.numberEnding, { last4: v.phone_last4 }) : "";
  digits.hidden = !v.phone_last4;
  var show = v.state === "waiting_qr" && !!v.qr_rev;
  part(card, "qr").hidden = !show;
  patchFacts(card, v.facts);
  if (!show) return;
  part(card, "qr-help").textContent = fill(v.phone_last4 ? T.scan.withDigits : T.scan.withoutDigits, { label: v.label, last4: v.phone_last4 || "" });
  var img = part(card, "qr-img");
  var src = "/_hub/qr/" + v.label + ".png?rev=" + v.qr_rev;
  if (img.getAttribute("src") !== src) img.setAttribute("src", src);
}
function patchFacts(card, facts) {
  var row = part(card, "facts");
  if (!row) return;
  row.hidden = !facts;
  if (!facts) return;
  [["saved", facts.saved], ["not-saved", facts.not_saved], ["transcribed", facts.transcribed]].forEach(function (f) {
    part(card, f[0]).textContent = f[1] || "";
    part(card, f[0] + "-box").hidden = !f[1];
  });
}
function summarize(list) {
  var waiting = [], down = [], unsaved = [], full = [], starting = false;
  list.forEach(function (v) {
    if (v.state === "waiting_qr") waiting.push([v.label, T.summary.waitingQr]);
    else if (v.state === "down" || v.state === "disconnected" || v.state === "mismatch") down.push([v.label, T.summary.notConnected]);
    else if (v.facts && v.facts.unsaved > 0) unsaved.push([v.label, T.summary.unsaved]);
    else if (v.facts && v.facts.no_space > 0) full.push([v.label, T.summary.noSpace]);
    if (v.state === "starting") starting = true;
  });
  var needs = waiting.concat(down, unsaved, full);
  if (needs.length) {
    var sentence = fill(needs[0][1], { label: needs[0][0] });
    return { text: needs.length > 1 ? fill(T.summary.more, { sentence: sentence, n: needs.length - 1 }) : sentence, label: needs[0][0] };
  }
  if (starting) return { text: T.states.starting, label: null };
  return { text: fill(list.length === 1 ? T.summary.one : T.summary.many, { n: list.length }), label: null };
}
var shown = null;
function patchSummary(list) {
  var line = document.getElementById("summary");
  var s = summarize(list);
  var key = s.label + "|" + s.text;
  if (!line || key === shown) return;
  shown = key;
  if (!s.label) { line.textContent = s.text; return; }
  var link = document.createElement("a");
  link.setAttribute("href", "#card-" + s.label);
  link.textContent = s.text;
  line.textContent = "";
  line.appendChild(link);
}
${COPY_HANDLER}
var busy = false;
var offline = document.getElementById("offline");
function poll() {
  if (busy || document.hidden) return;
  busy = true;
  fetch("/_hub/status.json", { cache: "no-store", credentials: "same-origin" })
    .then(function (r) {
      if (r.status === 401) { location.reload(); return null; }
      if (!r.ok) throw new Error("status " + r.status);
      return r.json();
    })
    .then(function (d) {
      if (!d) return;
      offline.hidden = true;
      d.instances.forEach(function (v) { if (cards[v.label]) patch(cards[v.label], v); });
      if (d.instances.length) patchSummary(d.instances);
    })
    .catch(function () { offline.hidden = false; })
    .then(function () { busy = false; });
}
setInterval(poll, INTERVAL);
document.addEventListener("visibilitychange", poll);
var target = document.querySelector(".is-target");
if (target) target.scrollIntoView({ block: "start" });
})();`;
}
