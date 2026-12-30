/** The Media section's own script: the list, its search and filters, the switches and, from
 * `media-delete-script.ts`, the deletion of a chat's files. Plain ES5. */
import { DELETION } from "./media-delete-script.ts";
import type { Strings } from "./strings.ts";

/** Short at first: a long open section pushes the next number's card far down on a phone. */
const FIRST_ROWS = 10;
const MORE_ROWS = 50;

export function mediaScript(t: Strings): string {
  const words = JSON.stringify({
    lang: t.htmlLang,
    media: t.media,
    file: t.facts.file,
    files: t.facts.files,
  }).replace(/</g, "\\u003c");
  return `(function () {
var T = ${words};
var M = T.media;
var FIRST_ROWS = ${FIRST_ROWS};
var MORE_ROWS = ${MORE_ROWS};
function fill(tpl, v) { return tpl.replace(/\\{(\\w+)\\}/g, function (m, k) { return k in v ? v[k] : m; }); }
function number(n, digits) { return n.toLocaleString(T.lang, { maximumFractionDigits: digits }); }
function size(bytes) {
  var units = ["B", "KB", "MB", "GB", "TB"], value = bytes, unit = 0;
  while (value >= 999.95 && unit < units.length - 1) { value /= 1000; unit++; }
  return number(value, 1) + " " + units[unit];
}
function plain(text) { return text.normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").toLowerCase(); }
function make(tag, className, text) {
  var node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function section(root) {
  function part(role) { return root.querySelector('[data-role="media-' + role + '"]'); }
  var list = part("list"), search = part("search"), more = part("more");
  var label = list.getAttribute("data-label");
  var url = "/_hub/media/" + label;
  var chats = {}, order = [], shown = [], token = "", autosave = true;
  var filter = "all", limit = FIRST_ROWS, seq = 0, applied = 0;

  function say(text, options) {
    var status = part("status");
    status.textContent = text;
    status.hidden = !text;
    part("retry").hidden = !(options && options.retry);
    part("signin").hidden = !(options && options.signIn);
  }
  function sessionEnded() { say(M.sessionEnded, { signIn: true }); }
${DELETION}
  function row(chat) {
    if (chat.row) return chat.row;
    var id = "m-" + label + "-" + chat.info.id;
    var item = make("li", "chat");
    var name = make("label", "chat-name");
    name.setAttribute("for", id);
    var meta = make("span", "chat-meta");
    meta.id = id + "-meta";
    var message = make("span", "chat-message");
    message.id = id + "-message";
    var control = make("span", "chat-control");
    var box = make("input", "switch");
    box.type = "checkbox";
    box.id = id;
    box.setAttribute("aria-describedby", meta.id + " " + message.id);
    box.addEventListener("change", function () { toggle(chat, box.checked); });
    var caption = make("span", "", M.saveSwitch);
    caption.setAttribute("aria-hidden", "true");
    control.appendChild(box);
    control.appendChild(caption);
    item.appendChild(name);
    item.appendChild(meta);
    item.appendChild(message);
    item.appendChild(control);
    chat.row = item;
    chat.parts = { name: name, meta: meta, message: message, box: box };
    deletionParts(chat, id);
    return item;
  }

  function nameOf(info) {
    if (info.name) return info.name;
    return info.last4 ? fill(M.numberEnding, { last4: info.last4 }) : M.noName;
  }

  function paint(chat) {
    if (!chat.row) return;
    var info = chat.info, p = chat.parts;
    p.name.textContent = nameOf(info);
    p.meta.textContent = [info.kind === "group" ? M.group : M.person, size(info.bytes),
      fill(info.files === 1 ? T.file : T.files, { n: number(info.files, 0) })].join(" · ");
    p.message.textContent = chat.pending ? M.saving : chat.message;
    p.box.checked = chat.want;
    p.box.disabled = !autosave || chat.unknown || chat.gone;
    paintDeletion(chat);
  }

  function matches(chat, needle) {
    if (filter === "groups" && chat.info.kind !== "group") return false;
    if (filter === "people" && chat.info.kind !== "person") return false;
    if (filter === "off" && chat.want) return false;
    return !needle || chat.text.indexOf(needle) !== -1;
  }

  /** Without a search the list holds the chats with files, and those switched off. */
  function listed(chat) { return chat.info.files > 0 || !chat.want || held(chat); }

  function counted(one, many, n, values) {
    values.n = number(n, 0);
    return fill(n === 1 ? one : many, values);
  }

  /** Only the shown rows exist in the page. */
  function draw() {
    var focused = document.activeElement;
    var needle = plain(search.value.trim());
    var matching = order.filter(function (chat) { return matches(chat, needle); });
    var found = order.filter(function (chat) {
      return held(chat) || (matches(chat, needle) && (needle || listed(chat)));
    });
    shown = found.filter(function (chat, at) { return at < limit || held(chat); });
    while (list.firstChild) list.removeChild(list.firstChild);
    shown.forEach(function (chat) {
      list.appendChild(row(chat));
      paint(chat);
    });
    var left = found.filter(function (chat) { return shown.indexOf(chat) === -1; });
    more.hidden = !left.length;
    if (left.length) {
      var bytes = left.reduce(function (sum, chat) { return sum + chat.info.bytes; }, 0);
      more.textContent = counted(M.moreOne, M.more, left.length, { size: size(bytes) });
    }
    var empty = part("empty");
    empty.textContent = needle || filter === "off" ? M.noMatch : M.empty;
    empty.hidden = found.length > 0;
    var unlisted = part("unlisted");
    var out = matching.filter(function (chat) { return found.indexOf(chat) === -1; }).length;
    unlisted.textContent = out ? counted(M.unlistedOne, M.unlisted, out, {}) : "";
    unlisted.hidden = !out;
    if (focused && list.contains(focused)) focused.focus();
  }

  /** \`asked\` is the request's number: an answer older than a switch leaves that switch alone. */
  function apply(data, asked) {
    token = data.csrf;
    autosave = data.autosave;
    var next = {}, previous = order;
    order = data.chats.map(function (info) {
      var chat = chats[info.id] || { switched: 0, message: "", pending: false, unknown: false, note: "", answered: 0, unsure: false, gone: false };
      readDeletion(chat, info, asked);
      chat.info = info;
      chat.text = plain(nameOf(info));
      if (chat.unknown && asked > chat.switched) {
        chat.unknown = chat.pending = false;
        chat.want = chat.saved = info.save;
        chat.message = M.timedOut;
      } else if (!chat.pending && asked > chat.switched) {
        chat.want = chat.saved = info.save;
        chat.message = "";
      }
      next[info.id] = chat;
      return chat;
    });
    chats = next;
    // Largest first; the sort is stable, so equal sizes keep the server's order.
    order.sort(function (a, b) { return b.info.bytes - a.info.bytes; });
    keepHeld(previous);
    part("controls").hidden = false;
    var notes = autosave ? [] : [M.autosaveOff];
    if (data.truncated) notes.push(fill(M.truncated, { n: number(data.chats.length, 0) }));
    say(notes.join(" "));
    draw();
  }

  function load() {
    var asked = ++seq;
    say(M.loading);
    var read = fetch(url + ".json", { cache: "no-store", credentials: "same-origin" })
      .then(function (r) {
        if (r.status === 200) return r.json().then(function (data) { return { data: data }; });
        return { status: r.status };
      });
    within(read, function (answer) {
        if (asked < applied) return;
        applied = asked;
        if (answer.data) return apply(answer.data, asked);
        if (answer.status === 401) return sessionEnded();
        if (answer.status === 404) {
          part("controls").hidden = true;
          return say(M.unavailable);
        }
        say(M.noAnswer, { retry: true });
    });
  }

  function announce(chat, text) { part("announce").textContent = nameOf(chat.info) + ": " + text; }

  /** One request at a time per chat; the last position wins. */
  function toggle(chat, save) {
    chat.want = save;
    chat.message = "";
    if (chat.pending) paint(chat);
    else send(chat);
  }

  function send(chat) {
    var save = chat.want;
    chat.pending = true;
    chat.switched = ++seq;
    paint(chat);
    announce(chat, M.saving);
    fetch(url, {
      method: "POST",
      cache: "no-store",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-csrf-token": token },
      body: JSON.stringify({ id: chat.info.id, save: save })
    })
      .then(function (r) { return r.status; }, function () { return 0; })
      .then(function (status) {
        chat.switched = ++seq;
        if (status === 200) {
          chat.saved = save;
          if (chat.want !== save) return send(chat);
          chat.pending = false;
          announce(chat, "");
        } else if (status === 504 || status === 0) {
          // The outcome is unknown: read what the number says before anything else is sent.
          chat.unknown = true;
          paint(chat);
          return load();
        } else {
          chat.pending = false;
          chat.want = chat.saved;
          chat.message = status === 401 ? M.sessionEnded : M.switchFailed;
          announce(chat, chat.message);
          if (status === 401) sessionEnded();
        }
        paint(chat);
      });
  }

  root.addEventListener("toggle", function () {
    if (!root.open) return;
    release();
    if (order.length) draw();
    load();
  });
  part("retry").addEventListener("click", function () {
    part("retry").hidden = true;
    load();
  });
  search.addEventListener("input", function () {
    release();
    limit = FIRST_ROWS;
    draw();
  });
  more.addEventListener("click", function () {
    var held = document.activeElement === more, before = shown;
    limit += MORE_ROWS;
    draw();
    if (!held || !more.hidden) return;
    var added = shown.filter(function (chat) { return before.indexOf(chat) === -1; })[0];
    if (added && !added.parts.box.disabled) added.parts.box.focus();
    else list.focus();
  });
  var buttons = root.querySelectorAll("[data-filter]");
  buttons.forEach(function (button) {
    button.addEventListener("click", function () {
      var chosen = button.getAttribute("data-filter");
      if (chosen !== filter) release();
      filter = chosen;
      limit = FIRST_ROWS;
      buttons.forEach(function (b) { b.setAttribute("aria-pressed", String(b === button)); });
      draw();
    });
  });
}

document.querySelectorAll("details.media").forEach(section);
})();`;
}
