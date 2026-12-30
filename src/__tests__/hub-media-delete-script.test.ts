/** Deleting a chat's saved files from the media section: its script against a stand-in DOM. */
import { describe, expect, it } from "vitest";
import { type Strings, stringsFor } from "../hub/strings.ts";
import { type Call, chat, en, id, list, rig } from "./helpers/media-rig.ts";
import type { Node } from "./helpers/mini-dom.ts";

const pt = stringsFor("pt-BR");
const DELETE_URL = "/_hub/media/personal/delete";
const LIST_URL = "/_hub/media/personal.json";

async function start(chats: unknown[] = [chat(1)], t: Strings = en, over = {}) {
  const r = rig(t);
  await r.open(chats, over);
  const part = (name: string, i = 0) => r.find(r.rows()[i], name);
  const shown = (node: Node | undefined) => node !== undefined && !node.hidden;
  const button = (i = 0) => part("chat-delete", i);
  const question = (i = 0) => part("chat-question", i);
  const asked = (i = 0) => part("chat-question-text", i).textContent;
  const cancel = (i = 0) => part("chat-cancel", i);
  const confirm = (i = 0) => part("chat-confirm", i);
  const note = (i = 0) => part("chat-delete-note", i).textContent;
  const announced = () => r.parts["delete-announce"].textContent;
  const press = (i = 0) => button(i).fire("click");
  /** Opens the question of row `i` and confirms it. */
  const remove = (i = 0) => {
    press(i);
    confirm(i).fire("click");
  };
  const body = (call: Call = r.last()) => JSON.parse(call.init.body ?? "{}");
  const sent = () => r.calls.filter((call) => call.url === DELETE_URL);
  const answer = (status: number, files?: number, deleted = 100, bytes = (files ?? 0) * 1000) =>
    r.last().answer(status, files === undefined ? {} : { id: id(1), deleted, files, bytes });
  const filter = (key: string) =>
    (r.filters.find((b) => b.getAttribute("data-filter") === key) as Node).fire("click");
  /** A reading of the list that is not an opening of the section. */
  const reread = (chats: unknown[], more = {}) => {
    r.parts.retry.fire("click");
    return r.last().answer(200, list(chats, more));
  };
  return {
    ...r,
    part,
    shown,
    button,
    question,
    asked,
    cancel,
    confirm,
    note,
    announced,
    press,
    remove,
    body,
    sent,
    answer,
    filter,
    reread,
  };
}

const many = (over = {}) => chat(1, { files: 250, bytes: 250_000, ...over });

describe("the button and the question", () => {
  it("offers to delete only for a chat that holds files", async () => {
    const r = await start([chat(1), chat(2, { files: 0, bytes: 0, save: false })]);

    expect(r.button(0).textContent).toBe("Delete files");
    expect(r.shown(r.button(0))).toBe(true);
    expect(r.shown(r.button(1))).toBe(false);
    expect(r.shown(r.question(0))).toBe(false);
  });

  it.each([
    [
      en,
      "Delete files",
      "Delete 2 files (1.5 MB) of Chat 1? This cannot be undone here. Messages and finished transcriptions stay. New files are still saved unless you turn the chat off.",
      "Delete 1 file (900 B) of Chat 2? This cannot be undone here. Messages and finished transcriptions stay.",
      "Cancel",
    ],
    [
      pt,
      "Apagar arquivos",
      "Apagar 2 arquivos (1,5 MB) de Chat 1? Isto não pode ser desfeito aqui. As mensagens e as transcrições já feitas ficam. Arquivos novos continuam sendo salvos, a não ser que você desligue a conversa.",
      "Apagar 1 arquivo (900 B) de Chat 2? Isto não pode ser desfeito aqui. As mensagens e as transcrições já feitas ficam.",
      "Cancelar",
    ],
  ])("asks with the name, the number and the size", async (t, words, on, off, no) => {
    const r = await start([chat(1), chat(2, { files: 1, bytes: 900, save: false })], t);

    r.press(0);
    expect(r.shown(r.question(0))).toBe(true);
    expect(r.asked(0)).toBe(on);
    expect(r.shown(r.button(0))).toBe(false);
    expect(r.confirm(0).textContent).toBe(words);
    expect(r.cancel(0).textContent).toBe(no);
    r.press(1);
    expect(r.asked(1)).toBe(off);
    // One question at a time.
    expect(r.shown(r.question(0))).toBe(false);
    expect(r.shown(r.button(0))).toBe(true);
    expect(r.sent()).toHaveLength(0);
  });

  it.each([
    [en, 1, "Delete 1 file of Chat 1?"],
    [en, 2, "Delete 2 files of Chat 1?"],
    [pt, 1, "Apagar 1 arquivo de Chat 1?"],
    [pt, 2, "Apagar 2 arquivos de Chat 1?"],
  ])("leaves an unknown size out", async (t, files, head) => {
    const r = await start([chat(1, { files, bytes: 0 })], t);

    r.press();

    expect(r.asked().startsWith(`${head} `)).toBe(true);
  });

  it.each([
    [en, "Keep this page open until it is done."],
    [pt, "Deixe esta página aberta até terminar."],
  ])("asks to keep the page open above 100 files", async (t, sentence) => {
    const r = await start([chat(1, { files: 101 }), chat(2, { files: 100 })], t);

    r.press(0);
    expect(r.asked(0)).toContain(sentence);
    r.press(1);
    expect(r.asked(1)).not.toContain(sentence);
  });

  it("moves the focus to Cancel, and back to the button on Cancel or Escape", async () => {
    const r = await start();

    r.press();
    expect(r.doc.activeElement).toBe(r.cancel());
    r.cancel().fire("click");
    expect(r.doc.activeElement).toBe(r.button());
    expect(r.shown(r.question())).toBe(false);

    r.press();
    r.question().fire("keydown", { key: "a" });
    expect(r.shown(r.question())).toBe(true);
    r.question().fire("keydown", { key: "Escape" });
    expect(r.shown(r.question())).toBe(false);
    expect(r.doc.activeElement).toBe(r.button());
  });

  it("takes a chat's name as text only", async () => {
    const r = await start([chat(1, { name: "<img src=x> {n}" })]);

    r.press();

    expect(r.asked()).toContain("of <img src=x> {n}?");
  });

  it("keeps its numbers while the list is read again, and sends those", async () => {
    const r = await start();
    r.press();

    await r.reread([chat(1, { files: 9, bytes: 9_000_000 })]);
    expect(r.asked()).toContain("Delete 2 files (1.5 MB)");
    expect(r.meta()).toContain("9 files");
    r.confirm().fire("click");

    expect(r.body()).toEqual({ id: id(1), files: 2, bytes: 1_500_000 });
  });
});

describe("a deletion", () => {
  it("sends what was shown, repeats with each answer until nothing is left", async () => {
    const r = await start([many()]);

    r.remove();

    expect(r.last().url).toBe(DELETE_URL);
    expect(r.last().init).toMatchObject({
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-csrf-token": "token-1" },
    });
    expect(r.body()).toEqual({ id: id(1), files: 250, bytes: 250_000 });
    expect(r.note()).toBe("Deleting… 250 left");
    expect(r.announced()).toBe("Chat 1: Deleting… 250 left");
    expect(r.shown(r.question())).toBe(false);
    expect(r.shown(r.button())).toBe(false);

    await r.answer(200, 150);
    expect(r.body()).toEqual({ id: id(1), files: 150, bytes: 150_000 });
    expect(r.note()).toBe("Deleting… 150 left");
    expect(r.meta()).toBe("Group · 150 KB · 150 files");
    // The start is said once, not every step.
    expect(r.announced()).toBe("Chat 1: Deleting… 250 left");
    await r.answer(200, 50);
    await r.answer(200, 0, 50);

    expect(r.sent()).toHaveLength(3);
    expect(r.note()).toBe("Files deleted.");
    expect(r.announced()).toBe("Chat 1: Files deleted.");
    expect(r.meta()).toBe("Group · 0 B · 0 files");
    expect(r.shown(r.button())).toBe(false);
    expect(r.doc.activeElement).toBe(r.box());
  });

  it("says it in Portuguese, one file in the singular", async () => {
    const r = await start([many()], pt);

    r.remove();
    expect(r.note()).toBe("Apagando… faltam 250");
    await r.answer(200, 1);
    expect(r.note()).toBe("Apagando… falta 1");
    await r.answer(200, 0, 1);
    expect(r.note()).toBe("Arquivos apagados.");
  });

  it("does not take the focus from where the person moved it", async () => {
    const r = await start([chat(1), chat(2)]);
    r.remove();
    r.box(1).focus();

    await r.answer(200, 0, 2);

    expect(r.doc.activeElement).toBe(r.box(1));
  });

  it("keeps another row's focus when a 409 asks again", async () => {
    const r = await start([chat(1), chat(2)]);
    r.remove();
    r.box(1).focus();

    await r.answer(409, 5, 0);

    expect(r.shown(r.question(0))).toBe(true);
    expect(r.doc.activeElement).toBe(r.box(1));
  });

  it("stops when an answer deleted nothing and files are left", async () => {
    const r = await start([many()]);
    r.remove();

    await r.answer(200, 250, 0);

    expect(r.sent()).toHaveLength(1);
    expect(r.note()).toBe("Not everything was deleted. 250 files are left.");
    expect(r.shown(r.button())).toBe(true);
  });

  it.each([
    [en, "The files changed meanwhile."],
    [pt, "Os arquivos mudaram nesse meio tempo."],
  ])("asks again with the new numbers after a 409", async (t, changed) => {
    const r = await start([chat(1)], t);
    r.remove();

    await r.answer(409, 5, 0);

    expect(r.sent()).toHaveLength(1);
    expect(r.shown(r.question())).toBe(true);
    expect(r.asked().startsWith(`${changed} `)).toBe(true);
    expect(r.asked()).toContain("5");
    expect(r.announced()).toBe(`Chat 1: ${changed}`);
    expect(r.doc.activeElement).toBe(r.cancel());
    r.confirm().fire("click");
    expect(r.body()).toEqual({ id: id(1), files: 5, bytes: 5000 });
  });

  it.each([
    [en, "There is nothing left to delete."],
    [pt, "Não há mais nada para apagar."],
  ])("says there is nothing left after a 409 with no file", async (t, sentence) => {
    const r = await start([chat(1)], t);
    r.remove();

    await r.answer(409, 0, 0);

    expect(r.shown(r.question())).toBe(false);
    expect(r.note()).toBe(sentence);
    expect(r.sent()).toHaveLength(1);
  });

  it.each([
    [en, 3, "Not everything was deleted. 3 files are left."],
    [en, 1, "Not everything was deleted. 1 file is left."],
    [pt, 3, "Nem tudo foi apagado. Restam 3 arquivos."],
    [pt, 1, "Nem tudo foi apagado. Resta 1 arquivo."],
  ])("says how many are left after a 502, and can be tried again", async (t, left, sentence) => {
    const r = await start([many()], t);
    r.remove();

    await r.answer(502, left);

    expect(r.note()).toBe(sentence);
    expect(r.shown(r.button())).toBe(true);
    expect(r.button().disabled).toBe(false);
    expect(r.sent()).toHaveLength(1);
    r.press();
    expect(r.note()).toBe("");
    r.confirm().fire("click");
    expect(r.body()).toEqual({ id: id(1), files: left, bytes: left * 1000 });
  });

  it("gets the new numbers when a repeat after a 502 finds the last removal ended", async () => {
    const r = await start([chat(1)]);
    r.remove();
    await r.answer(502, 2, 0);

    r.remove();
    await r.answer(409, 1, 0);

    expect(r.shown(r.question())).toBe(true);
    expect(r.asked()).toContain("Delete 1 file");
  });

  it.each([404, 403, 400])("says it did not work after %i and reads the list", async (status) => {
    const r = await start();
    r.remove();

    await r.answer(status);

    expect(r.note()).toBe("That did not work.");
    expect(r.announced()).toBe("Chat 1: That did not work.");
    expect(r.last().url).toBe(LIST_URL);
    await r.last().answer(200, list([chat(1)], { csrf: "token-2" }));
    expect(r.note()).toBe("That did not work.");
    r.remove();
    expect(r.last().init.headers).toMatchObject({ "x-csrf-token": "token-2" });
  });

  it("ends as the switch does when the session ended", async () => {
    const r = await start();
    r.remove();

    await r.answer(401);

    expect(r.note()).toBe(en.media.sessionEnded);
    expect(r.parts.signin.hidden).toBe(false);
    expect(r.calls).toHaveLength(2);
  });

  it.each([
    ["504", 504],
    ["a lost connection", 0],
    ["a 502 without numbers", 502],
    ["a 200 without numbers", 200],
    ["a 500", 500],
  ])("sends nothing again after %s, and reads the list", async (_what, status) => {
    const r = await start();
    r.remove();

    await r.answer(status);

    expect(r.note()).toBe("It is not known what was deleted.");
    expect(r.announced()).toBe("Chat 1: It is not known what was deleted.");
    expect(r.button().disabled).toBe(true);
    expect(r.last().url).toBe(LIST_URL);
    await r.last().answer(200, list([chat(1, { files: 1, bytes: 1000 })]));
    expect(r.note()).toBe("It is not known what was deleted. This is what the number says now.");
    expect(r.meta()).toContain("1 file");
    expect(r.button().disabled).toBe(false);
    expect(r.sent()).toHaveLength(1);
  });

  it("keeps the button disabled until a reading succeeds", async () => {
    const r = await start();
    r.remove();
    await r.answer(504);
    await r.last().answer(502);

    expect(r.button().disabled).toBe(true);
    expect(r.parts.retry.hidden).toBe(false);
    r.parts.retry.fire("click");
    expect(r.last().url).toBe(LIST_URL);
    await r.last().answer(200, list([chat(1)]));
    expect(r.button().disabled).toBe(false);
  });

  it("gives up on a deletion after 30 seconds, and ignores a later answer", async () => {
    const r = await start([many()]);
    r.remove();
    const late = r.last();

    await r.expire(30_000);

    expect(r.note()).toBe("It is not known what was deleted.");
    expect(r.last().url).toBe(LIST_URL);
    await late.answer(200, { id: id(1), deleted: 100, files: 150, bytes: 1 });
    expect(r.sent()).toHaveLength(1);
    expect(r.note()).toBe("It is not known what was deleted.");
  });

  it("gives up on a list after 30 seconds", async () => {
    const r = rig();
    r.root.open = true;
    r.root.fire("toggle");

    await r.expire(30_000);

    expect(r.parts.status.textContent).toBe(en.media.noAnswer);
    expect(r.parts.retry.hidden).toBe(false);
  });

  it("is not undone by a list asked for before its last answer", async () => {
    const r = await start([many()]);
    r.remove();
    const first = r.last();
    r.root.fire("toggle");
    const early = r.last();

    await first.answer(200, { id: id(1), deleted: 250, files: 0, bytes: 0 });
    await early.answer(200, list([many()]));

    expect(r.meta()).toContain("0 files");
    expect(r.note()).toBe("Files deleted.");
  });

  it("keeps its message and state through a reading made meanwhile", async () => {
    const r = await start([many()]);
    r.remove();
    const request = r.last();

    await r.reread([many({ files: 240 })]);
    expect(r.note()).toBe("Deleting… 250 left");
    expect(r.shown(r.button())).toBe(false);
    await r.reread([], { truncated: true });
    expect(r.note()).toBe("Deleting… 250 left");
    expect(r.box().disabled).toBe(false);

    await request.answer(200, { id: id(1), deleted: 250, files: 0, bytes: 0 });
    expect(r.note()).toBe("Files deleted.");
  });

  it("lets the switch work, each with its own message", async () => {
    const r = await start([many()]);
    r.remove();
    const request = r.last();

    r.flip();
    expect(r.message()).toBe(en.media.saving);
    expect(r.note()).toBe("Deleting… 250 left");
    await r.last().answer(502);
    expect(r.message()).toBe(en.media.switchFailed);
    await request.answer(502, { id: id(1), deleted: 1, files: 249, bytes: 249_000 });
    expect(r.message()).toBe(en.media.switchFailed);
    expect(r.note()).toBe("Not everything was deleted. 249 files are left.");
    r.flip();
    expect(r.note()).toBe("Not everything was deleted. 249 files are left.");
  });

  it("says nothing about new files once the chat is off", async () => {
    const r = await start();
    r.press();

    r.flip();
    expect(r.asked()).not.toContain("New files");
    // Also while the first switch is still being sent.
    r.flip();
    expect(r.asked()).toContain("New files");
  });
});

describe("a row that is held", () => {
  const two = [chat(1, { bytes: 9000 }), chat(2, { bytes: 5000 })];
  const emptied = [chat(2, { bytes: 5000 }), chat(1, { files: 0, bytes: 0 })];

  it("stays in its place with no file left until the section is opened again", async () => {
    const r = await start(two);
    r.remove();
    await r.answer(200, 0, 2);

    expect(r.names()).toEqual(["Chat 1", "Chat 2"]);
    r.root.fire("toggle");
    await r.last().answer(200, list(emptied));
    // Opening the section again lets it go.
    expect(r.names()).toEqual(["Chat 2"]);
  });

  it("stays through a reading that is not an opening", async () => {
    const r = await start(two);
    r.remove();
    await r.answer(502);
    await r.last().answer(200, list(emptied));

    expect(r.names()).toEqual(["Chat 1", "Chat 2"]);
    expect(r.shown(r.button(0))).toBe(false);
  });

  it.each([
    ["the search", (r: Awaited<ReturnType<typeof start>>) => r.type("chat 2")],
    ["the filter", (r: Awaited<ReturnType<typeof start>>) => r.filter("people")],
  ])("is let go when %s changes", async (_what, change) => {
    const r = await start(two);
    r.remove();
    await r.answer(200, 0, 2);

    change(r);
    r.type("");
    r.filter("all");

    expect(r.names()).toEqual(["Chat 2"]);
  });

  it("stays through a change of search and filter while it is being deleted", async () => {
    const r = await start(two);
    r.remove();

    r.type("zzz");
    expect(r.names()).toEqual(["Chat 1"]);
    expect(r.parts.empty.hidden).toBe(true);
    r.type("");
    r.filter("people");
    expect(r.names()).toEqual(["Chat 1"]);
    expect(r.note()).toBe("Deleting… 2 left");
  });

  it("stays beyond the first rows", async () => {
    const r = await start(Array.from({ length: 12 }, (_, i) => chat(i, { bytes: 100 - i })));
    r.parts.more.fire("click");
    r.remove(11);
    r.filter("groups");
    expect(r.names()).toHaveLength(11);
    expect(r.parts.more.textContent).toContain("1 chat ");
  });

  it("is an ordinary row again when a later list has its chat", async () => {
    const r = await start(two);
    r.press(0);
    await r.reread([chat(2, { bytes: 5000 })], { truncated: true });

    await r.reread(two);

    expect(r.note()).toBe("");
    expect(r.button().disabled).toBe(false);
    expect(r.box().disabled).toBe(false);
  });

  it.each([
    [en, "That did not work. This chat is no longer in the list."],
    [pt, "Não deu certo. Esta conversa não está mais na lista."],
  ])("says when the chat left the list, with its controls disabled", async (t, sentence) => {
    const r = await start(two, t);
    r.press(0);

    await r.reread([chat(2, { bytes: 5000 })], { truncated: true });

    expect(r.names()).toEqual(["Chat 1", "Chat 2"]);
    expect(r.note()).toBe(sentence);
    expect(r.meta()).toContain("2 ");
    expect(r.shown(r.question())).toBe(false);
    expect(r.button().disabled).toBe(true);
    expect(r.box().disabled).toBe(true);
    r.root.fire("toggle");
    await r.last().answer(200, list([chat(2, { bytes: 5000 })]));
    expect(r.names()).toEqual(["Chat 2"]);
  });
});
