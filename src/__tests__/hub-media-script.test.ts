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
];

function rig(t: Strings = en) {
  const doc = new Doc();
  const root = doc.createElement("details");
  const parts = Object.fromEntries(ROLES.map((role) => [role, doc.createElement(role)]));
  for (const role of ["signin", "retry", "controls", "more"]) parts[role].hidden = true;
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

    expect(r.names()).toEqual(["<img src=x>", "Number ending 4321", "No name"]);
    expect(r.meta(0)).toBe("Group · 1.5 MB · 2 files");
    expect(r.meta(1)).toBe("Person · 900 B · 1 file");
    expect(r.box(0).checked).toBe(true);
    expect(r.box(1).checked).toBe(false);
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
