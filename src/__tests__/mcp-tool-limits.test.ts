import pino from "pino";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { registerChatsTools } from "../mcp/tools/chats.ts";
import { registerContactsTools } from "../mcp/tools/contacts.ts";
import { registerMessagesTools } from "../mcp/tools/messages.ts";
import type { ToolDeps, ToolRegistrar } from "../mcp/tools/types.ts";

function schemas(): Record<string, z.ZodType> {
  const found: Record<string, z.ZodType> = {};
  const registrar = {
    addTool: (tool: { name: string; parameters: z.ZodType }) => {
      found[tool.name] = tool.parameters;
    },
  } as unknown as ToolRegistrar;
  const logger = pino({ level: "silent" });
  const deps: ToolDeps = { mcpLogger: logger, waLogger: logger };
  registerMessagesTools(registrar, deps);
  registerChatsTools(registrar, deps);
  registerContactsTools(registrar, deps);
  return found;
}

const base: Record<string, Record<string, unknown>> = {
  list_messages: { chat_jid: "5531@s.whatsapp.net" },
  get_messages_today: {},
  search_messages: { query: "pix" },
  list_chats: {},
  list_contacts: {},
};

describe("tool row limits", () => {
  const tools = schemas();

  it.each(Object.keys(base))("%s takes a limit of 200 and refuses 201", (name) => {
    const schema = tools[name];
    expect(schema, name).toBeDefined();
    expect(schema.safeParse({ ...base[name], limit: 200 }).success).toBe(true);
    expect(schema.safeParse({ ...base[name], limit: 201 }).success).toBe(false);
  });

  it.each(["before", "after"])("get_message_context caps %s at 50", (side) => {
    const schema = tools.get_message_context;
    const args = { chat_jid: "5531@s.whatsapp.net", message_id: "M1" };
    expect(schema.safeParse({ ...args, [side]: 50 }).success).toBe(true);
    expect(schema.safeParse({ ...args, [side]: 51 }).success).toBe(false);
  });
});
