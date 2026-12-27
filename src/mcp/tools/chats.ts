import { z } from "zod";

import { getChat, getChats } from "../../database.ts";
import { listUnanswered } from "../../db/unanswered.ts";
import { formatDbChatForJson, formatUnansweredForJson } from "../../formatters.ts";
import type { ToolDeps, ToolRegistrar } from "./types.ts";

export function registerChatsTools(server: ToolRegistrar, deps: ToolDeps): void {
  const { mcpLogger } = deps;

  server.addTool({
    name: "list_chats",
    description: "List WhatsApp chats with metadata and filtering",
    parameters: z.object({
      limit: z
        .number()
        .int()
        .positive()
        .optional()
        .default(20)
        .describe("Max chats per page (default 20)"),
      page: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .default(0)
        .describe("Page number (0-indexed, default 0)"),
      sort_by: z
        .enum(["last_active", "name"])
        .optional()
        .default("last_active")
        .describe("Sort order: 'last_active' (default) or 'name'"),
      query: z.string().optional().describe("Optional filter by chat name or JID"),
      include_last_message: z
        .boolean()
        .optional()
        .default(true)
        .describe("Include last message details (default true)"),
    }),
    execute: async ({ limit, page, sort_by, query, include_last_message }) => {
      mcpLogger.info(
        `[MCP Tool] Executing list_chats: limit=${limit}, page=${page}, sort=${sort_by}, query=${query}`,
      );
      const chats = getChats(limit, page, sort_by, query ?? null, include_last_message);
      if (!chats.length) {
        const matching = query ? ` matching "${query}"` : "";
        return page === 0
          ? `No chats found${matching}.`
          : `No more chats found on page ${page}${matching}.`;
      }
      return JSON.stringify(chats.map(formatDbChatForJson), null, 2);
    },
  });

  server.addTool({
    name: "get_chat",
    description: "Get detailed information about a specific chat",
    parameters: z.object({
      chat_jid: z.string().describe("The JID of the chat to retrieve"),
      include_last_message: z
        .boolean()
        .optional()
        .default(true)
        .describe("Include last message details (default true)"),
    }),
    execute: async ({ chat_jid, include_last_message }) => {
      mcpLogger.info(`[MCP Tool] Executing get_chat for ${chat_jid}`);
      const chat = getChat(chat_jid, include_last_message);
      if (!chat) {
        throw new Error(`Chat with JID ${chat_jid} not found.`);
      }
      return JSON.stringify(formatDbChatForJson(chat), null, 2);
    },
  });

  server.addTool({
    name: "list_unanswered",
    description:
      "Who is waiting for a reply: chats where the other person wrote last, with how many messages wait, since when, and the last one. Most recent first. People only by default; news channels and status posts are never listed. Chats where only a short closing waits ('ok', 'obrigado', a thumbs up) are left out. Known limit: reactions are not stored, so a chat answered only with a reaction still shows as waiting.",
    parameters: z.object({
      days: z
        .number()
        .int()
        .positive()
        .max(365)
        .optional()
        .default(14)
        .describe("Only chats whose last message is at most this many days old (default 14)"),
      include_groups: z
        .boolean()
        .optional()
        .default(false)
        .describe("Also list groups where someone else wrote last (default false)"),
      include_closings: z
        .boolean()
        .optional()
        .default(false)
        .describe("Also list chats where only a short closing waits (default false)"),
      limit: z
        .number()
        .int()
        .positive()
        .max(200)
        .optional()
        .default(50)
        .describe("Max chats (default 50); `total` says how many there are"),
    }),
    execute: async ({ days, include_groups, include_closings, limit }) => {
      mcpLogger.info(
        `[MCP Tool] Executing list_unanswered: days=${days}, groups=${include_groups}, closings=${include_closings}`,
      );
      const chats = listUnanswered({
        now: new Date(),
        days,
        includeGroups: include_groups,
        includeClosings: include_closings,
      });
      if (!chats.length) return `No chats waiting for a reply in the last ${days} days.`;
      return JSON.stringify(
        { total: chats.length, chats: chats.slice(0, limit).map(formatUnansweredForJson) },
        null,
        2,
      );
    },
  });
}
