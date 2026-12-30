/** The media section's own script, run against a stand-in DOM and a `fetch` the test answers. */
import vm from "node:vm";
import { mediaScript } from "../../hub/media-script.ts";
import { type Strings, stringsFor } from "../../hub/strings.ts";
import { Doc, type Node } from "./mini-dom.ts";

export const en = stringsFor("en");
export const id = (n: number) => String(n).padStart(22, "a");
export const chat = (n: number, over: Record<string, unknown> = {}) => ({
  id: id(n),
  name: `Chat ${n}`,
  kind: "group",
  files: 2,
  bytes: 1_500_000,
  last: "2026-12-28",
  save: true,
  ...over,
});
export const list = (chats: unknown[], over: Record<string, unknown> = {}) => ({
  autosave: true,
  csrf: "token-1",
  chats,
  ...over,
});

export interface Call {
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
  "delete-announce",
  "unlisted",
];

export function rig(t: Strings = en) {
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
    querySelector: (selector: string) => parts[/media-([a-z-]+)/.exec(selector)?.[1] ?? ""],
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
          // A fresh copy each time, as a browser parses one.
          else
            resolve({
              status,
              json: () => Promise.resolve(body && JSON.parse(JSON.stringify(body))),
            });
          await settle();
        },
      });
    });
  Object.assign(doc, {
    querySelectorAll: (selector: string) => (selector === "details.media" ? [root] : []),
  });
  /** The page's time limits, run only when a test says they are over. */
  const timers = new Map<number, { run: () => void; ms: number }>();
  let lastTimer = 0;
  const setTimeout = (run: () => void, ms: number) => {
    timers.set(++lastTimer, { run, ms });
    return lastTimer;
  };
  const clearTimeout = (timer: number) => timers.delete(timer);
  const expire = async (ms: number) => {
    for (const [timer, { run }] of [...timers].filter(([, t]) => t.ms === ms)) {
      timers.delete(timer);
      run();
    }
    await settle();
  };
  vm.runInNewContext(mediaScript(t), { document: doc, fetch, setTimeout, clearTimeout });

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
    expire,
    find,
    rows,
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
