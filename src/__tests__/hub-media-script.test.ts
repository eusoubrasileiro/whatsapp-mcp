/** The media section's own script, run against a stand-in DOM and a `fetch` the test answers. */
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { mediaScript } from "../hub/media-script.ts";
import { type Strings, stringsFor } from "../hub/strings.ts";
import { Doc, type Node } from "./helpers/mini-dom.ts";

const en = stringsFor("en");
const id = (n: number) => String(n).padStart(22, "a");
const chat = (n: number, over: Record<string, unknown> = {}) => ({
  id: id(n),
  name: `Chat ${n}`,
  kind: "group",
  files: 2,
  bytes: 1_500_000,
  last: "2026-12-28",
  save: true,
  ...over,
});
const list = (chats: unknown[], over: Record<string, unknown> = {}) => ({
  autosave: true,
  csrf: "token-1",
  chats,
  ...over,
});

interface Call {
  url: string;
  init: { method?: string; headers?: Record<string, string>; body?: string };
  /** `0` is a network failure. */
  answer(status: number, body?: unknown): Promise<void>;
}

const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
};

const ROLES = [
  "status",
  "signin",
  "retry",
  "controls",
  "search",
  "empty",
  "list",
  "more",
  "announce",
  "unlisted",
];

function rig(t: Strings = en) {
  const doc = new Doc();
  const root = doc.createElement("details");
  const parts = Object.fromEntries(ROLES.map((role) => [role, doc.createElement(role)]));
  for (const role of ["signin", "retry", "controls", "more", "unlisted"]) parts[role].hidden = true;
  parts.list.setAttribute("data-label", "personal");
  const filters = ["all", "groups", "people", "off"].map((key) => {
    const button = doc.createElement("button");
    button.setAttribute("data-filter", key);
    button.setAttribute("aria-pressed", String(key === "all"));
    return button;
  });
  Object.assign(root, {
    querySelector: (selector: string) => parts[/media-([a-z]+)/.exec(selector)?.[1] ?? ""],
    querySelectorAll: () => filters,
  });
  const calls: Call[] = [];
  const fetch = (url: string, init: Call["init"]) =>
    new Promise((resolve, reject) => {
      calls.push({
        url,
        init,
        async answer(status, body) {
          if (status === 0) reject(new Error("offline"));
          else resolve({ status, json: () => Promise.resolve(body) });
          await settle();
        },
      });
    });
  Object.assign(doc, {
    querySelectorAll: (selector: string) => (selector === "details.media" ? [root] : []),
  });
  vm.runInNewContext(mediaScript(t), { document: doc, fetch });

  const rows = () => parts.list.children;
  const find = (row: Node, className: string) =>
    row.all().find((node) => node.className === className) as Node;
  const open = async (chats: unknown[] = [chat(1)], over: Record<string, unknown> = {}) => {
    root.open = true;
    root.fire("toggle");
    await calls[calls.length - 1].answer(200, list(chats, over));
  };
  return {
    doc,
    root,
    parts,
    filters,
    calls,
    open,
    last: () => calls[calls.length - 1],
    names: () => rows().map((row) => find(row, "chat-name").textContent),
    box: (i = 0) => find(rows()[i], "switch"),
    meta: (i = 0) => find(rows()[i], "chat-meta").textContent,
    message: (i = 0) => find(rows()[i], "chat-message").textContent,
    flip(i = 0) {
      const box = find(rows()[i], "switch");
      box.checked = !box.checked;
      box.fire("change");
    },
    type(text: string) {
      parts.search.value = text;
      parts.search.fire("input");
    },
  };
}

describe("opening the section", () => {
  it("asks for the list only then, and not when it closes", async () => {
    const r = rig();
    expect(r.calls).toHaveLength(0);

    await r.open();

    expect(r.last().url).toBe("/_hub/media/personal.json");
    expect(r.last().init).toMatchObject({ cache: "no-store", credentials: "same-origin" });
    expect(r.parts.controls.hidden).toBe(false);
    expect(r.parts.status.hidden).toBe(true);
    r.root.open = false;
    r.root.fire("toggle");
    expect(r.calls).toHaveLength(1);
  });

  it("draws each chat with its name, what it is, and a switch labelled by the name", async () => {
    const r = rig();

    await r.open([
      chat(1, { name: "<img src=x>" }),
      chat(2, { name: null, last4: "4321", kind: "person", files: 1, bytes: 900, save: false }),
      chat(3, { name: null, kind: "person" }),
    ]);

    expect(r.names()).toEqual(["<img src=x>", "No name", "Number ending 4321"]);
    expect(r.meta(0)).toBe("Group · 1.5 MB · 2 files");
    expect(r.meta(2)).toBe("Person · 900 B · 1 file");
    expect(r.box(0).checked).toBe(true);
    expect(r.box(2).checked).toBe(false);
    const name = r.parts.list.children[0].children[0];
    expect(name.tag).toBe("label");
    expect(name.getAttribute("for")).toBe(r.box(0).id);
  });

  it("writes sizes and words in the page's language", async () => {
    const r = rig(stringsFor("pt-BR"));

    await r.open([chat(1)]);

    expect(r.meta()).toBe("Grupo · 1,5 MB · 2 arquivos");
  });

  it.each([
    [en, "Only the 2 largest chats are listed; the search does not reach the others."],
    [
      stringsFor("pt-BR"),
      "Só as 2 maiores conversas estão na lista; a busca não alcança as outras.",
    ],
  ])("says when the list was cut", async (t, sentence) => {
    const r = rig(t);

    await r.open([chat(1), chat(2)], { truncated: true });

    expect(r.parts.status.hidden).toBe(false);
    expect(r.parts.status.textContent).toBe(sentence);
  });

  it("says both when the list was cut and saving on arrival is off", async () => {
    const r = rig();

    await r.open([chat(1)], { truncated: true, autosave: false });

    expect(r.parts.status.textContent).toBe(
      `${en.media.autosaveOff} Only the 1 largest chats are listed; the search does not reach the others.`,
    );
  });

  it("says so for an empty list", async () => {
    const r = rig();

    await r.open([]);

    expect(r.parts.empty.hidden).toBe(false);
    expect(r.parts.empty.textContent).toBe(en.media.empty);
  });

  it("disables the switches and says why when saving on arrival is off", async () => {
    const r = rig();

    await r.open([chat(1)], { autosave: false });

    expect(r.box().disabled).toBe(true);
    expect(r.parts.status.textContent).toBe(en.media.autosaveOff);
  });
});

describe("a list that could not be read", () => {
  async function failed(status: number) {
    const r = rig();
    r.root.open = true;
    r.root.fire("toggle");
    expect(r.parts.status.textContent).toBe(en.media.loading);
    await r.last().answer(status);
    return r;
  }

  it.each([500, 502, 429, 403, 0])("offers to try again after %i", async (status) => {
    const r = await failed(status);

    expect(r.parts.status.textContent).toBe(en.media.noAnswer);
    expect(r.parts.retry.hidden).toBe(false);
    r.parts.retry.fire("click");
    expect(r.parts.retry.hidden).toBe(true);
    await r.last().answer(200, list([chat(1)]));
    expect(r.names()).toEqual(["Chat 1"]);
  });

  it("says the number does not have it after a 404", async () => {
    const r = await failed(404);

    expect(r.parts.status.textContent).toBe(en.media.unavailable);
    expect(r.parts.retry.hidden).toBe(true);
    expect(r.parts.controls.hidden).toBe(true);
  });

  it("links to the PIN page once the session ended", async () => {
    const r = await failed(401);

    expect(r.parts.status.textContent).toBe(en.media.sessionEnded);
    expect(r.parts.signin.hidden).toBe(false);
  });
});

describe("search, filters and the page of rows", () => {
  const many = Array.from({ length: 120 }, (_, i) =>
    chat(i, { name: i === 110 ? "Família Ávila" : `Chat ${i}` }),
  );

  it("shows 10, then 50 more each time", async () => {
    const r = rig();
    await r.open(many);

    expect(r.names()).toHaveLength(10);
    expect(r.parts.more.hidden).toBe(false);
    r.parts.more.fire("click");
    expect(r.names()).toHaveLength(60);
    r.parts.more.fire("click");
    expect(r.names()).toHaveLength(110);
    r.parts.more.fire("click");
    expect(r.names()).toHaveLength(120);
    expect(r.parts.more.hidden).toBe(true);
  });

  it("searches all of them, not minding accents or case", async () => {
    const r = rig();
    await r.open(many);

    r.type("  familia avila ");
    expect(r.names()).toEqual(["Família Ávila"]);
    r.type("zzz");
    expect(r.names()).toEqual([]);
    expect(r.parts.empty.textContent).toBe(en.media.noMatch);
    r.type("");
    expect(r.names()).toHaveLength(10);
    expect(r.parts.empty.hidden).toBe(true);
  });

  it.each([
    ["groups", ["Chat 1", "Chat 3"]],
    ["people", ["Chat 2"]],
    ["off", ["Chat 3"]],
  ])("filters %s", async (key, names) => {
    const r = rig();
    await r.open([chat(1), chat(2, { kind: "person" }), chat(3, { save: false })]);

    const button = r.filters.find((b) => b.getAttribute("data-filter") === key) as Node;
    button.fire("click");

    expect(r.names()).toEqual(names);
    expect(r.filters.map((b) => b.getAttribute("aria-pressed"))).toEqual(
      r.filters.map((b) => String(b === button)),
    );
  });

  it("keeps the focus on a switch when the list is drawn again", async () => {
    const r = rig();
    await r.open([chat(1), chat(2)]);
    r.box(1).focus();
    const focused = r.box(1);

    r.type("chat 2");

    expect(r.doc.activeElement).toBe(focused);
  });
});

describe("a switch", () => {
  const body = (call: Call) => JSON.parse(call.init.body ?? "{}");

  it("is sent at once with the token, shows that it is being saved, and stays", async () => {
    const r = rig();
    await r.open();

    r.flip();

    expect(r.last().url).toBe("/_hub/media/personal");
    expect(r.last().init).toMatchObject({
      method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": "token-1" },
    });
    expect(body(r.last())).toEqual({ id: id(1), save: false });
    expect(r.message()).toBe(en.media.saving);
    await r.last().answer(200, { id: id(1), save: false });
    expect(r.message()).toBe("");
    expect(r.box().checked).toBe(false);
    expect(r.calls).toHaveLength(2);
  });

  it.each([
    [502, en.media.switchFailed],
    [404, en.media.switchFailed],
    [403, en.media.switchFailed],
    [401, en.media.sessionEnded],
  ])("goes back with a sentence after %i", async (status, sentence) => {
    const r = rig();
    await r.open();

    r.flip();
    await r.last().answer(status);

    expect(r.box().checked).toBe(true);
    expect(r.message()).toBe(sentence);
    expect(r.parts.announce.textContent).toBe(`Chat 1: ${sentence}`);
    expect(r.parts.signin.hidden).toBe(status !== 401);
    expect(r.calls).toHaveLength(2);
  });

  it("sends one request at a time per chat, and the last position wins", async () => {
    const r = rig();
    await r.open([chat(1), chat(2)]);

    r.flip(0);
    r.flip(0);
    r.flip(0);
    r.flip(0);
    expect(r.calls).toHaveLength(2);
    r.flip(1);
    expect(r.calls).toHaveLength(3);

    await r.calls[1].answer(200);
    expect(r.calls).toHaveLength(4);
    expect(body(r.last())).toEqual({ id: id(1), save: true });
    await r.last().answer(200);
    expect(r.box(0).checked).toBe(true);
    expect(r.message(0)).toBe("");
  });

  it("sends nothing more when the last position is the one already sent", async () => {
    const r = rig();
    await r.open();

    r.flip();
    r.flip();
    r.flip();
    await r.last().answer(200);

    expect(r.calls).toHaveLength(2);
    expect(r.box().checked).toBe(false);
  });

  it.each([504, 0])("reads the list again after an unknown outcome (%i)", async (status) => {
    const r = rig();
    await r.open();

    r.flip();
    await r.last().answer(status);

    expect(r.last().url).toBe("/_hub/media/personal.json");
    expect(r.box().disabled).toBe(true);
    await r.last().answer(200, list([chat(1, { save: false })]));
    expect(r.box().checked).toBe(false);
    expect(r.box().disabled).toBe(false);
    expect(r.message()).toBe(en.media.timedOut);
    r.flip();
    expect(body(r.last())).toEqual({ id: id(1), save: true });
  });

  it("sends nothing more while that reading fails", async () => {
    const r = rig();
    await r.open();
    r.flip();
    await r.last().answer(504);
    await r.last().answer(502);

    expect(r.box().disabled).toBe(true);
    expect(r.parts.retry.hidden).toBe(false);
    r.parts.retry.fire("click");
    await r.last().answer(200, list([chat(1)]));
    expect(r.box().checked).toBe(true);
    expect(r.box().disabled).toBe(false);
  });

  it("is not undone by a list asked for before it", async () => {
    const r = rig();
    await r.open();
    r.root.fire("toggle");
    const early = r.last();

    r.flip();
    const sent = r.last();
    await sent.answer(200);
    await early.answer(200, list([chat(1, { save: true, files: 9 })]));

    expect(r.box().checked).toBe(false);
    expect(r.meta()).toContain("9 files");
  });

  it("stays in progress through a list that arrives meanwhile", async () => {
    const r = rig();
    await r.open();
    r.flip();
    r.root.fire("toggle");

    await r.last().answer(200, list([chat(1)]));

    expect(r.box().checked).toBe(false);
    expect(r.message()).toBe(en.media.saving);
  });

  it("ignores a list older than one already shown", async () => {
    const r = rig();
    await r.open();
    r.root.fire("toggle");
    const early = r.last();
    r.root.fire("toggle");
    await r.last().answer(200, list([chat(2)]));

    await early.answer(200, list([chat(3)]));

    expect(r.names()).toEqual(["Chat 2"]);
  });
});

describe("which chats are listed", () => {
  const sized = (n: number, bytes: number, over: Record<string, unknown> = {}) =>
    chat(n, { bytes, files: 1, ...over });
  const bare = (n: number, over: Record<string, unknown> = {}) =>
    chat(n, { bytes: 0, files: 0, ...over });
  const mixed = [
    sized(1, 10),
    bare(2),
    sized(3, 30, { kind: "person" }),
    sized(4, 10),
    bare(5, { save: false }),
    bare(6, { kind: "person" }),
    sized(7, 0, { kind: "person" }),
  ];
  const press = (r: ReturnType<typeof rig>, key: string) =>
    (r.filters.find((b) => b.getAttribute("data-filter") === key) as Node).fire("click");

  it.each([
    ["all", ["Chat 3", "Chat 1", "Chat 4", "Chat 5", "Chat 7"]],
    ["groups", ["Chat 1", "Chat 4", "Chat 5"]],
    ["people", ["Chat 3", "Chat 7"]],
    ["off", ["Chat 5"]],
  ])("holds those with files or off, largest first, under %s", async (key, names) => {
    const r = rig();
    await r.open(mixed);

    press(r, key);

    expect(r.names()).toEqual(names);
  });

  it("finds every chat that matches the text and the filter, with files or not", async () => {
    const r = rig();
    await r.open(mixed);

    r.type("chat");
    expect(r.names()).toEqual([3, 1, 4, 2, 5, 6, 7].map((n) => `Chat ${n}`));
    press(r, "people");
    expect(r.names()).toEqual(["Chat 3", "Chat 6", "Chat 7"]);
    expect(r.parts.unlisted.hidden).toBe(true);
  });

  it.each([
    [
      en,
      "2 chats without files are not listed. The search finds them.",
      "1 chat without files is not listed. The search finds it.",
    ],
    [
      stringsFor("pt-BR"),
      "2 conversas sem arquivos não aparecem na lista. A busca encontra.",
      "1 conversa sem arquivos não aparece na lista. A busca encontra.",
    ],
  ])("says how many are not listed, within the filter", async (t, two, one) => {
    const r = rig(t);
    await r.open(mixed);

    expect(r.parts.unlisted.textContent).toBe(two);
    expect(r.parts.unlisted.hidden).toBe(false);
    press(r, "people");
    expect(r.parts.unlisted.textContent).toBe(one);
    press(r, "groups");
    expect(r.parts.unlisted.textContent).toBe(one);
    press(r, "off");
    expect(r.parts.unlisted.hidden).toBe(true);
    press(r, "all");
    r.type("chat");
    expect(r.parts.unlisted.hidden).toBe(true);
    r.type("");
    expect(r.parts.unlisted.textContent).toBe(two);
  });

  it("counts only the chats received when the list was cut", async () => {
    const r = rig();

    await r.open([sized(1, 10), bare(2)], { truncated: true });

    expect(r.parts.status.textContent).toContain("Only the 2 largest chats");
    expect(r.parts.unlisted.textContent).toBe(
      "1 chat without files is not listed. The search finds it.",
    );
  });

  it.each([
    [en, "No chat has files yet.", "2 chats without files are not listed. The search finds them."],
    [
      stringsFor("pt-BR"),
      "Nenhuma conversa tem arquivos ainda.",
      "2 conversas sem arquivos não aparecem na lista. A busca encontra.",
    ],
  ])("says that no chat holds files", async (t, empty, hidden) => {
    const r = rig(t);
    await r.open([bare(1), bare(2)]);

    for (const key of ["all", "groups"]) {
      press(r, key);
      expect(r.parts.empty.hidden).toBe(false);
      expect(r.parts.empty.textContent).toBe(empty);
      expect(r.parts.unlisted.textContent).toBe(hidden);
    }
    press(r, "people");
    expect(r.parts.empty.textContent).toBe(empty);
    expect(r.parts.unlisted.hidden).toBe(true);
    press(r, "off");
    expect(r.parts.empty.textContent).toBe(t.media.noMatch);
    press(r, "all");
    r.type("zzz");
    expect(r.parts.empty.textContent).toBe(t.media.noMatch);
  });

  it("keeps a switched chat's row until the list is drawn again", async () => {
    const r = rig();
    await r.open([bare(1, { save: false }), sized(2, 10)]);
    expect(r.names()).toEqual(["Chat 2", "Chat 1"]);

    r.flip(1);
    await r.last().answer(200);
    expect(r.names()).toEqual(["Chat 2", "Chat 1"]);
    expect(r.parts.unlisted.hidden).toBe(true);

    press(r, "all");
    expect(r.names()).toEqual(["Chat 2"]);
    expect(r.parts.unlisted.hidden).toBe(false);
  });

  it("keeps a chat switched off through the search listed once the search is cleared", async () => {
    const r = rig();
    await r.open([bare(1), sized(2, 10)]);

    r.type("chat 1");
    r.flip(0);
    r.type("");

    expect(r.names()).toEqual(["Chat 2", "Chat 1"]);
  });

  it("follows the switch as shown, and a failed request does not draw the list again", async () => {
    const r = rig();
    await r.open([bare(1, { save: false })]);

    r.flip();
    press(r, "all");
    expect(r.names()).toEqual([]);
    await r.last().answer(502);
    expect(r.names()).toEqual([]);

    press(r, "all");
    expect(r.names()).toEqual(["Chat 1"]);
    r.flip();
    await r.last().answer(502);
    expect(r.message()).toBe(en.media.switchFailed);
    expect(r.names()).toEqual(["Chat 1"]);
  });

  it("returns to the first 10 rows in the same order when the search is cleared", async () => {
    const r = rig();
    await r.open(Array.from({ length: 30 }, (_, i) => sized(i, 100 - i)));
    r.parts.more.fire("click");
    r.type("chat 2");
    r.type("");

    expect(r.names()).toEqual(Array.from({ length: 10 }, (_, i) => `Chat ${i}`));
  });
});

describe('"Show more"', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => chat(i, { bytes: 1_000_000 }));

  it.each([
    [en, "Show more (51 chats · 51 MB)", "Show more (1 chat · 1 MB)"],
    [
      stringsFor("pt-BR"),
      "Mostrar mais (51 conversas · 51 MB)",
      "Mostrar mais (1 conversa · 1 MB)",
    ],
  ])("says how many are left and their size", async (t, first, last) => {
    const r = rig(t);
    await r.open(many(61));

    expect(r.parts.more.textContent).toBe(first);
    r.parts.more.fire("click");
    expect(r.parts.more.textContent).toBe(last);
  });

  it("keeps the focus on the button while it stays", async () => {
    const r = rig();
    await r.open(many(120));
    r.parts.more.focus();

    r.parts.more.fire("click");

    expect(r.doc.activeElement).toBe(r.parts.more);
  });

  it("moves it to the first new switch when the button is gone", async () => {
    const r = rig();
    await r.open(many(12));
    r.parts.more.focus();

    r.parts.more.fire("click");

    expect(r.parts.more.hidden).toBe(true);
    expect(r.doc.activeElement).toBe(r.box(10));
  });

  it("moves it to the list when that switch is disabled", async () => {
    const r = rig();
    await r.open(many(12), { autosave: false });
    r.parts.more.focus();

    r.parts.more.fire("click");

    expect(r.doc.activeElement).toBe(r.parts.list);
  });

  it("moves it to the first row not shown before, wherever it lands", async () => {
    const r = rig();
    await r.open(Array.from({ length: 11 }, (_, i) => chat(i, { save: false })));
    (r.filters[3] as Node).fire("click");
    r.flip(0);
    r.flip(1);
    r.parts.more.focus();

    r.parts.more.fire("click");

    expect(r.names()).toHaveLength(9);
    expect(r.doc.activeElement).toBe(r.box(8));
  });

  it("leaves the focus alone when the click did not come from the button's focus", async () => {
    const r = rig();
    await r.open(many(12));

    r.parts.more.fire("click");

    expect(r.doc.activeElement).toBeNull();
  });
});
