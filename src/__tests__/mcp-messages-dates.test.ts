import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../database.ts", () => ({
  getMessagesWithDateFilter: vi.fn(() => []),
  searchMessages: vi.fn(() => []),
  getMessagesAround: vi.fn(() => null),
}));

import { getMessagesWithDateFilter, searchMessages } from "../database.ts";
import { registerMessagesTools } from "../mcp/tools/messages.ts";
import type { ToolRegistrar } from "../mcp/tools/types.ts";

type Execute = (args: Record<string, unknown>) => Promise<unknown>;

function tools(): Record<string, Execute> {
  const found: Record<string, Execute> = {};
  const registrar = {
    addTool: (tool: { name: string; execute: Execute }) => {
      found[tool.name] = tool.execute;
    },
  } as unknown as ToolRegistrar;
  const logger = pino({ level: "silent" });
  registerMessagesTools(registrar, { mcpLogger: logger, waLogger: logger });
  return found;
}

describe("message tools read dates in MESSAGES_TIME_ZONE", () => {
  beforeEach(() => {
    vi.stubEnv("MESSAGES_TIME_ZONE", "America/Sao_Paulo");
    vi.mocked(getMessagesWithDateFilter).mockClear();
    vi.mocked(searchMessages).mockClear();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("get_messages_today starts at local midnight, even late in the evening", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-15T01:30:00Z"), toFake: ["Date"] });

    await tools().get_messages_today({ limit: 50 });

    expect(vi.mocked(getMessagesWithDateFilter).mock.calls[0][1]).toBe("2026-12-14T03:00:00.000Z");
  });

  it("list_messages turns date-only bounds into a whole-day UTC range", async () => {
    await tools().list_messages({
      chat_jid: "5531@s.whatsapp.net",
      limit: 20,
      page: 0,
      from_date: "2025-01-01",
      to_date: "2025-01-31",
    });

    expect(vi.mocked(getMessagesWithDateFilter).mock.calls[0].slice(1, 3)).toEqual([
      "2025-01-01T03:00:00.000Z",
      "2025-02-01T03:00:00.000Z",
    ]);
  });

  it("search_messages refuses a bound that is not a date", async () => {
    await expect(
      tools().search_messages({ query: "pix", from_date: "ontem", limit: 10, page: 0 }),
    ).rejects.toThrow(/Not a valid date/);
    expect(searchMessages).not.toHaveBeenCalled();
  });
});
