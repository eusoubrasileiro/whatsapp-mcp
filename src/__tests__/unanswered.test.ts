import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  initializeDatabase,
  resetDatabase,
  storeChat,
  storeContact,
  storeMessage,
} from "../database.ts";
import { listUnanswered } from "../db/unanswered.ts";
import { registerChatsTools } from "../mcp/tools/chats.ts";
import { makeMessage } from "./helpers/make-message.ts";

const NOW = new Date("2026-12-27T12:00:00.000Z");
const ANA = "111@lid";
const BIA = "222@s.whatsapp.net";
const GROUP = "333@g.us";

let nextId = 0;
/** A message `minutesAgo` before NOW, from them unless `mine`. */
function say(chat: string, content: string, minutesAgo: number, mine = false): void {
  storeMessage(
    makeMessage({
      id: `m${++nextId}`,
      chat_jid: chat,
      sender: mine ? null : chat,
      content,
      timestamp: new Date(NOW.getTime() - minutesAgo * 60_000),
      is_from_me: mine,
    }),
  );
}

const waiting = (opts: Partial<Parameters<typeof listUnanswered>[0]> = {}) =>
  listUnanswered({ now: NOW, days: 14, includeGroups: false, includeClosings: false, ...opts });
const jids = (opts?: Parameters<typeof waiting>[0]) => waiting(opts).map((c) => c.jid);

describe("listUnanswered", () => {
  beforeEach(() => {
    initializeDatabase(":memory:");
  });
  afterEach(() => {
    resetDatabase();
  });

  it("reports how many messages wait, since when, and the last one", () => {
    storeContact({ jid: ANA, name: "Ana" });
    say(ANA, "old question", 100);
    say(ANA, "answered", 90, true);
    say(ANA, "How much is it?", 60);
    say(ANA, "Hello?", 30);

    expect(waiting()).toEqual([
      {
        jid: ANA,
        name: "Ana",
        waiting_count: 2,
        waiting_since: "2026-12-27T11:00:00.000Z",
        last_message: "Hello?",
        last_message_time: "2026-12-27T11:30:00.000Z",
        last_sender: ANA,
      },
    ]);
  });

  it("leaves out a chat where we wrote last", () => {
    say(ANA, "How much is it?", 60);
    say(ANA, "R$ 90", 30, true);

    expect(waiting()).toEqual([]);
  });

  it("lists a chat we never answered", () => {
    say(BIA, "Hi, I got your number from Ana", 60);

    expect(waiting()[0]).toMatchObject({ jid: BIA, waiting_count: 1 });
  });

  it("puts the most recent message first", () => {
    say(ANA, "first", 60);
    say(BIA, "second", 30);

    expect(jids()).toEqual([BIA, ANA]);
  });

  it("shows groups only on request, and news channels and status posts never", () => {
    say(GROUP, "Anyone there?", 10);
    say("444@newsletter", "News", 10);
    say("status@broadcast", "Story", 10);

    expect(jids()).toEqual([]);
    expect(jids({ includeGroups: true })).toEqual([GROUP]);
  });

  it("looks back only the given number of days, from the last message", () => {
    say(ANA, "long ago", 15 * 24 * 60);
    say(BIA, "started long ago", 20 * 24 * 60);
    say(BIA, "and again", 13 * 24 * 60);

    expect(waiting()).toMatchObject([{ jid: BIA, waiting_count: 2 }]);
    expect(jids({ days: 16 })).toEqual([BIA, ANA]);
  });

  describe("closings", () => {
    it.each([
      "ok",
      "Ok!",
      "obrigado",
      "Muito obrigada 🙏",
      "Beleza, valeu!",
      "Combinado, até amanhã",
      "Thank you so much",
      "👍",
      "👍🏽",
      "❤️",
    ])("skips a chat that ended with %j", (closing) => {
      say(ANA, "It arrives on Friday", 60, true);
      say(ANA, closing, 30);

      expect(jids()).toEqual([]);
      expect(jids({ includeClosings: true })).toEqual([ANA]);
    });

    it.each(["ok?", "ok, e o preço?", "sim", "?", "...", "[Audio]", "obrigado mas não chegou"])(
      "keeps a chat that ended with %j",
      (content) => {
        say(ANA, "It arrives on Friday", 60, true);
        say(ANA, content, 30);

        expect(jids()).toEqual([ANA]);
      },
    );

    it("keeps a chat whose question was followed by a thank-you", () => {
      say(ANA, "How much is it?", 60);
      say(ANA, "Obrigada", 59);

      expect(waiting()).toMatchObject([{ jid: ANA, waiting_count: 2, last_message: "Obrigada" }]);
    });
  });
});

describe("list_unanswered tool", () => {
  type Tool = { name: string; description: string; parameters: any; execute: any };
  let tool: Tool;

  beforeEach(() => {
    initializeDatabase(":memory:");
    const tools: Tool[] = [];
    registerChatsTools(
      { addTool: (t: Tool) => tools.push(t) } as any,
      { mcpLogger: { info: () => {} } } as any,
    );
    tool = tools.find((t) => t.name === "list_unanswered")!;
  });
  afterEach(() => {
    resetDatabase();
  });

  const run = (args: Record<string, unknown> = {}) => tool.execute(tool.parameters.parse(args), {});
  const recent = (chat: string, minutesAgo: number) =>
    storeMessage(
      makeMessage({
        id: `t-${chat}`,
        chat_jid: chat,
        content: "Hi",
        timestamp: new Date(Date.now() - minutesAgo * 60_000),
        is_from_me: false,
      }),
    );

  it("returns the page and the total, so a cut list is visible", async () => {
    recent(ANA, 5);
    recent(BIA, 10);

    const result = JSON.parse(await run({ limit: 1 }));

    expect(result.total).toBe(2);
    expect(result.chats.map((c: any) => c.jid)).toEqual([ANA]);
  });

  it("says so when nobody is waiting", async () => {
    storeChat({ jid: ANA });
    expect(await run()).toBe("No chats waiting for a reply in the last 14 days.");
  });

  it("tells the agent that reactions do not count as an answer", () => {
    expect(tool.description).toMatch(/reaction/i);
  });
});
