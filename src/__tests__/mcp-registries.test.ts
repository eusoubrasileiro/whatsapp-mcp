import { FastMCP } from "fastmcp";
import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import { registerActionsTools } from "../mcp/tools/actions.ts";
import { registerChatsTools } from "../mcp/tools/chats.ts";
import { registerConnectionTools } from "../mcp/tools/connection.ts";
import { registerContactsTools } from "../mcp/tools/contacts.ts";
import { registerGroupsTools } from "../mcp/tools/groups.ts";
import { registerMediaTools } from "../mcp/tools/media.ts";
import { registerMessagesTools } from "../mcp/tools/messages.ts";
import { registerMonitoringTools } from "../mcp/tools/monitoring.ts";
import { registerSendingTools } from "../mcp/tools/sending.ts";
import type { ToolDeps, ToolRegistrar } from "../mcp/tools/types.ts";
import { registerWebhooksTools } from "../mcp/tools/webhooks.ts";
import { startMcpServer } from "../mcp.ts";

function createStubRegistrar(): { registrar: ToolRegistrar; names: string[] } {
  const names: string[] = [];
  const registrar: ToolRegistrar = {
    addTool: ((tool: { name: string }) => {
      names.push(tool.name);
    }) as ToolRegistrar["addTool"],
  };
  return { registrar, names };
}

function deps(): ToolDeps {
  const logger = pino({ level: "silent" });
  return { mcpLogger: logger, waLogger: logger };
}

describe("MCP tool registries", () => {
  it("connection registers get_connection_status and logout", () => {
    const { registrar, names } = createStubRegistrar();
    registerConnectionTools(registrar, deps());
    expect(names).toEqual(["get_connection_status", "logout"]);
  });

  it("contacts registers search_contacts and list_contacts", () => {
    const { registrar, names } = createStubRegistrar();
    registerContactsTools(registrar, deps());
    expect(names).toEqual(["search_contacts", "list_contacts"]);
  });

  it("messages registers list/today/search/context tools", () => {
    const { registrar, names } = createStubRegistrar();
    registerMessagesTools(registrar, deps());
    expect(names).toEqual([
      "list_messages",
      "get_messages_today",
      "search_messages",
      "get_message_context",
    ]);
  });

  it("monitoring registers get_new_messages, wait_for_messages and follow_chat", () => {
    const { registrar, names } = createStubRegistrar();
    registerMonitoringTools(registrar, deps());
    expect(names).toEqual(["get_new_messages", "wait_for_messages", "follow_chat"]);
  });

  it("chats registers list_chats, get_chat and list_unanswered", () => {
    const { registrar, names } = createStubRegistrar();
    registerChatsTools(registrar, deps());
    expect(names).toEqual(["list_chats", "get_chat", "list_unanswered"]);
  });

  it("groups registers get_group_info", () => {
    const { registrar, names } = createStubRegistrar();
    registerGroupsTools(registrar, deps());
    expect(names).toEqual(["get_group_info"]);
  });

  it("sending registers send_message and send_file", () => {
    const { registrar, names } = createStubRegistrar();
    registerSendingTools(registrar, deps());
    expect(names).toEqual(["send_message", "send_file"]);
  });

  it("actions registers react/delete/mark_read", () => {
    const { registrar, names } = createStubRegistrar();
    registerActionsTools(registrar, deps());
    expect(names).toEqual(["react_to_message", "delete_message", "mark_chat_read"]);
  });

  it("media registers download_media", () => {
    const { registrar, names } = createStubRegistrar();
    registerMediaTools(registrar, deps());
    expect(names).toEqual(["download_media"]);
  });

  it("webhooks registers register/deregister/list tools", () => {
    const { registrar, names } = createStubRegistrar();
    registerWebhooksTools(registrar, deps());
    expect(names).toEqual(["register_webhook", "deregister_webhook", "list_webhooks"]);
  });
});

describe("startMcpServer", () => {
  it("re-exports startMcpServer from src/mcp.ts", async () => {
    const mod = await import("../mcp.ts");
    expect(typeof mod.startMcpServer).toBe("function");
  });

  it("starts stdio even if the HTTP OAuth issuer is invalid", async () => {
    const start = vi.spyOn(FastMCP.prototype, "start").mockResolvedValue(undefined);
    vi.stubEnv("MCP_TRANSPORT", "stdio");
    vi.stubEnv("MCP_AUTH_TOKEN", "test-token");
    vi.stubEnv("OAUTH_ISSUER_URL", "invalid-http-issuer");
    try {
      const { mcpLogger, waLogger } = deps();
      await expect(startMcpServer(mcpLogger, waLogger)).resolves.toEqual({ oauthRequests: null });
      expect(start).toHaveBeenCalledExactlyOnceWith();
    } finally {
      start.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});
