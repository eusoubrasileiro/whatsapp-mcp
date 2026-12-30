import fs from "node:fs";
import type { Server } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import pino, { type Logger } from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Collaborators that would touch a real database, S3 or WhatsApp are replaced; the three
// HTTP servers (QR, upload, follow_chat stream) are the real ones and really listen.
const h = vi.hoisted(() => ({
  calls: [] as string[],
  startWhatsAppConnection: vi.fn(),
  initializeDatabase: vi.fn(),
  ensureBucketReady: vi.fn(),
  startMcpServer: vi.fn(),
  socketState: { socket: null as { user?: { id: string } } | null },
  // Tripwire: nothing reachable over the QR port may ever call this.
  triggerRepair: vi.fn(),
}));

vi.mock("../database.ts", () => ({
  initializeDatabase: h.initializeDatabase,
  setDatabaseLogger: vi.fn(() => h.calls.push("setDatabaseLogger")),
}));
vi.mock("../db/media-chats.ts", () => ({
  listMediaChats: () => ({ chats: [], saved: { files: 0, bytes: 0 } }),
  countNotSaved: () => ({ files: 0, gone: 0, failed: 0, too_big: 0 }),
  setMediaChatSave: () => true,
  transcribedSeconds: () => 0,
  findListedChat: () => "120363000000000001@g.us",
}));
vi.mock("../db/media-delete.ts", () => ({
  mediaChatTotals: () => ({ files: 1, bytes: 100 }),
  savedFilesOf: () => [],
  markMediaDeleted: vi.fn(),
}));
vi.mock("../webhooks/registry.ts", () => ({
  loadRegistry: vi.fn(() => h.calls.push("loadRegistry")),
}));
vi.mock("../storage.ts", () => ({
  ensureBucketReady: h.ensureBucketReady,
  putUpload: vi.fn(),
}));
vi.mock("../mcp.ts", () => ({ startMcpServer: h.startMcpServer }));
vi.mock("../whatsapp.ts", () => ({
  startWhatsAppConnection: h.startWhatsAppConnection,
  getConnectionState: () => ({
    status: "disconnected",
    qrCode: null,
    qrAscii: null,
    user: null,
    syncProgress: { chats: 0, contacts: 0, messages: 0, lastBatchAt: null },
  }),
  socketState: h.socketState,
  triggerRepair: h.triggerRepair,
  transcribeMediaMessage: vi.fn(),
}));

import { createAppLoggers, type RunningServers, startServers } from "../server-startup.ts";
import { recordingLogger } from "./helpers/recording-logger.ts";

const silent = (): Logger => pino({ level: "silent" });

function portOf(server: Server | net.Server): number {
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("server is not listening on a TCP port");
  return addr.port;
}

/** A port nothing listens on right now (bind to 0, read it, release it). */
async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = portOf(probe);
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/** True when something accepts a TCP connection on `port`. */
function accepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

async function closeAll(running: RunningServers): Promise<void> {
  for (const s of [running.qr, running.upload, running.stream]) {
    if (s?.listening) await new Promise<void>((resolve) => s.close(() => resolve()));
  }
}

describe("startServers", () => {
  let running: RunningServers | undefined;

  beforeEach(() => {
    h.calls.length = 0;
    h.initializeDatabase.mockReset().mockImplementation(() => h.calls.push("initializeDatabase"));
    h.ensureBucketReady.mockReset().mockImplementation(async () => {
      h.calls.push("ensureBucketReady");
    });
    h.startMcpServer.mockReset().mockImplementation(async () => {
      h.calls.push("startMcpServer");
      return { oauthRequests: null };
    });
    h.startWhatsAppConnection.mockReset();
    h.triggerRepair.mockReset();
    vi.stubEnv("QR_SERVER_PORT", "0");
    vi.stubEnv("UPLOAD_SERVER_PORT", "0");
    vi.stubEnv("STREAM_SERVER_PORT", "0");
    vi.stubEnv("S3_ENABLED", undefined);
    vi.stubEnv("MCP_AUTH_TOKEN", undefined);
    vi.stubEnv("MCP_ALLOW_NO_AUTH", undefined);
    vi.stubEnv("MCP_TRANSPORT", undefined);
    vi.stubEnv("INSTANCE_LABEL", undefined);
    vi.stubEnv("INSTANCE_DESCRIPTION", undefined);
    vi.stubEnv("EXPECTED_WA_NUMBER", undefined);
    vi.stubEnv("HUB_INSTANCE_SECRET", undefined);
    h.socketState.socket = null;
  });

  afterEach(async () => {
    if (running) await closeAll(running);
    running = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("initialises the database and the webhook registry before the MCP server starts", async () => {
    running = await startServers({ mcpLogger: silent(), waLogger: silent() });

    expect(h.calls).toEqual([
      "setDatabaseLogger",
      "initializeDatabase",
      "loadRegistry",
      "startMcpServer",
    ]);
  });

  it("starts the MCP server before any side server accepts a connection", async () => {
    const qrPort = await freePort();
    vi.stubEnv("QR_SERVER_PORT", String(qrPort));
    let qrAcceptedDuringMcpStart: boolean | undefined;
    h.startMcpServer.mockImplementation(async () => {
      qrAcceptedDuringMcpStart = await accepts(qrPort);
      return { oauthRequests: null };
    });

    running = await startServers({ mcpLogger: silent(), waLogger: silent() });

    expect(qrAcceptedDuringMcpStart).toBe(false);
    expect(await accepts(qrPort)).toBe(true);
  });

  it("serves the QR liveness route on the QR server it returns", async () => {
    running = await startServers({ mcpLogger: silent(), waLogger: silent() });

    const res = await fetch(`http://127.0.0.1:${portOf(running.qr)}/live`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ live: true });
  });

  it("reports the disconnected state on /health without ever connecting to WhatsApp", async () => {
    running = await startServers({ mcpLogger: silent(), waLogger: silent() });

    const res = await fetch(`http://127.0.0.1:${portOf(running.qr)}/health`);

    expect((await res.json()).status).toBe("disconnected");
    expect(h.startWhatsAppConnection).not.toHaveBeenCalled();
  });

  describe("instance identity", () => {
    const qrUrl = (r: RunningServers, route: string) => `http://127.0.0.1:${portOf(r.qr)}${route}`;

    it("passes no identity on, and leaves /health unlabelled, without INSTANCE_LABEL", async () => {
      vi.stubEnv("INSTANCE_DESCRIPTION", "orphan description");

      running = await startServers({ mcpLogger: silent(), waLogger: silent() });

      expect(h.startMcpServer).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        null,
        expect.anything(),
      );
      expect(await (await fetch(qrUrl(running, "/health"))).json()).not.toHaveProperty("instance");
    });

    it("reads the identity once and hands it to the MCP server and /health", async () => {
      vi.stubEnv("INSTANCE_LABEL", " Empresa ");
      vi.stubEnv("INSTANCE_DESCRIPTION", "the company line");

      running = await startServers({ mcpLogger: silent(), waLogger: silent() });

      const identity = { label: "empresa", description: "the company line" };
      expect(h.startMcpServer).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        identity,
        expect.anything(),
      );
      expect((await (await fetch(qrUrl(running, "/health"))).json()).instance).toEqual(identity);
    });

    it("reports the last four digits of the socket's paired number on /health, live", async () => {
      vi.stubEnv("INSTANCE_LABEL", "empresa");
      running = await startServers({ mcpLogger: silent(), waLogger: silent() });
      const health = async () => (await fetch(qrUrl(running as RunningServers, "/health"))).json();

      expect(await health()).not.toHaveProperty("phone_last4");

      h.socketState.socket = { user: { id: "5500000001234:7@s.whatsapp.net" } };
      expect((await health()).phone_last4).toBe("1234");

      h.socketState.socket = null;
      expect(await health()).not.toHaveProperty("phone_last4");
    });
  });

  it("never unlinks WhatsApp from the QR port: POST /repair and POST / do not reach triggerRepair", async () => {
    running = await startServers({ mcpLogger: silent(), waLogger: silent() });
    const base = `http://127.0.0.1:${portOf(running.qr)}`;

    const repair = await fetch(`${base}/repair`, { method: "POST", redirect: "manual" });
    const root = await fetch(`${base}/`, { method: "POST", redirect: "manual" });

    expect(h.triggerRepair).not.toHaveBeenCalled();
    expect(repair.status).toBe(404);
    expect([404, 405]).toContain(root.status);
  });

  it("answers the follow_chat stream port with 426 (upgrade required)", async () => {
    running = await startServers({ mcpLogger: silent(), waLogger: silent() });

    const res = await fetch(`http://127.0.0.1:${portOf(running.stream)}/`);

    expect(res.status).toBe(426);
  });

  it("starts neither the S3 bucket check nor the upload server when S3 is disabled", async () => {
    running = await startServers({ mcpLogger: silent(), waLogger: silent() });

    expect(h.ensureBucketReady).not.toHaveBeenCalled();
    expect(running.upload).toBeNull();
  });

  it("does not treat S3_ENABLED=false (or any non-'true' value) as enabled", async () => {
    vi.stubEnv("S3_ENABLED", "false");

    running = await startServers({ mcpLogger: silent(), waLogger: silent() });

    expect(h.ensureBucketReady).not.toHaveBeenCalled();
    expect(running.upload).toBeNull();
  });

  describe("with S3_ENABLED=true", () => {
    beforeEach(() => {
      vi.stubEnv("S3_ENABLED", "true");
      vi.stubEnv("MCP_AUTH_TOKEN", "s3cret");
    });

    it("ensures the bucket after the registry and before the MCP server starts", async () => {
      running = await startServers({ mcpLogger: silent(), waLogger: silent() });

      expect(h.calls).toEqual([
        "setDatabaseLogger",
        "initializeDatabase",
        "loadRegistry",
        "ensureBucketReady",
        "startMcpServer",
      ]);
    });

    it("returns a listening upload server whose /upload is gated by MCP_AUTH_TOKEN", async () => {
      vi.stubEnv("MCP_AUTH_TOKEN", "s3cret");

      running = await startServers({ mcpLogger: silent(), waLogger: silent() });
      const url = `http://127.0.0.1:${portOf(running.upload as Server)}/upload`;

      const anonymous = await fetch(url, { method: "POST", body: "x" });
      const wrong = await fetch(url, {
        method: "POST",
        body: "x",
        headers: { authorization: "Bearer nope" },
      });
      const authed = await fetch(url, {
        method: "POST",
        body: "not an image",
        headers: { authorization: "Bearer s3cret" },
      });

      expect(anonymous.status).toBe(401);
      expect(wrong.status).toBe(401);
      expect(authed.status).toBe(415); // past auth, rejected by the MIME sniff
    });

    it("refuses to start the upload server without MCP_AUTH_TOKEN, before anything starts", async () => {
      vi.stubEnv("MCP_AUTH_TOKEN", undefined);
      await expect(startServers({ mcpLogger: silent(), waLogger: silent() })).rejects.toThrow(
        "MCP_AUTH_TOKEN is not set, so the upload server would accept anyone. Set MCP_AUTH_TOKEN, or MCP_ALLOW_NO_AUTH=true on a development machine.",
      );
      expect(h.calls).toEqual([]);
      expect(h.startMcpServer).not.toHaveBeenCalled();
    });

    it("leaves /upload open without a token only when MCP_ALLOW_NO_AUTH=true", async () => {
      vi.stubEnv("MCP_AUTH_TOKEN", undefined);
      vi.stubEnv("MCP_ALLOW_NO_AUTH", "true");
      running = await startServers({ mcpLogger: silent(), waLogger: silent() });

      const res = await fetch(`http://127.0.0.1:${portOf(running.upload as Server)}/upload`, {
        method: "POST",
        body: "not an image",
      });

      expect(res.status).toBe(415);
    });

    it("rejects and never starts the MCP server when the bucket cannot be prepared", async () => {
      h.ensureBucketReady.mockRejectedValue(new Error("connect ECONNREFUSED 127.0.0.1:9000"));

      await expect(startServers({ mcpLogger: silent(), waLogger: silent() })).rejects.toThrow(
        /ECONNREFUSED/,
      );

      expect(h.startMcpServer).not.toHaveBeenCalled();
    });
  });

  describe("without MCP_AUTH_TOKEN", () => {
    it("starts over stdio, where no network listener needs the token", async () => {
      running = await startServers({ mcpLogger: silent(), waLogger: silent() });
      expect(h.startMcpServer).toHaveBeenCalledOnce();
    });

    it.each(["httpstream", "HTTP", "sse"])(
      "refuses the %s transport before anything starts",
      async (transport) => {
        vi.stubEnv("MCP_TRANSPORT", transport);
        await expect(startServers({ mcpLogger: silent(), waLogger: silent() })).rejects.toThrow(
          "MCP_AUTH_TOKEN is not set, so the MCP endpoint would accept anyone. Set MCP_AUTH_TOKEN, or MCP_ALLOW_NO_AUTH=true on a development machine.",
        );
        expect(h.calls).toEqual([]);
      },
    );

    it.each(["", "   "])("treats a blank token (%j) as no token", async (token) => {
      vi.stubEnv("MCP_TRANSPORT", "httpstream");
      vi.stubEnv("MCP_AUTH_TOKEN", token);
      await expect(startServers({ mcpLogger: silent(), waLogger: silent() })).rejects.toThrow(
        /MCP_AUTH_TOKEN is not set/,
      );
    });

    it.each(["true", " TRUE "])("starts over HTTP when MCP_ALLOW_NO_AUTH is %j", async (flag) => {
      vi.stubEnv("MCP_TRANSPORT", "httpstream");
      vi.stubEnv("MCP_ALLOW_NO_AUTH", flag);
      running = await startServers({ mcpLogger: silent(), waLogger: silent() });
      expect(h.startMcpServer).toHaveBeenCalledOnce();
    });

    it.each(["1", "yes", "false", ""])("is not unlocked by MCP_ALLOW_NO_AUTH=%j", async (flag) => {
      vi.stubEnv("MCP_TRANSPORT", "httpstream");
      vi.stubEnv("MCP_ALLOW_NO_AUTH", flag);
      await expect(startServers({ mcpLogger: silent(), waLogger: silent() })).rejects.toThrow(
        /MCP_AUTH_TOKEN is not set/,
      );
    });

    it("names both listeners when both would be open", async () => {
      vi.stubEnv("MCP_TRANSPORT", "httpstream");
      vi.stubEnv("S3_ENABLED", "true");
      await expect(startServers({ mcpLogger: silent(), waLogger: silent() })).rejects.toThrow(
        "MCP_AUTH_TOKEN is not set, so the MCP endpoint and the upload server would accept anyone.",
      );
    });

    it("starts over HTTP with a token", async () => {
      vi.stubEnv("MCP_TRANSPORT", "httpstream");
      vi.stubEnv("MCP_AUTH_TOKEN", "s3cret");
      running = await startServers({ mcpLogger: silent(), waLogger: silent() });
      expect(h.startMcpServer).toHaveBeenCalledOnce();
    });
  });

  it("rejects, and opens no side server, when the MCP server fails to start", async () => {
    const qrPort = await freePort();
    vi.stubEnv("QR_SERVER_PORT", String(qrPort));
    h.startMcpServer.mockRejectedValue(new Error("port in use"));

    await expect(startServers({ mcpLogger: silent(), waLogger: silent() })).rejects.toThrow(
      "port in use",
    );

    expect(await accepts(qrPort)).toBe(false);
  });

  it("rejects when the database cannot be initialised and goes no further", async () => {
    h.initializeDatabase.mockImplementation(() => {
      throw new Error("SQLITE_CANTOPEN");
    });

    await expect(startServers({ mcpLogger: silent(), waLogger: silent() })).rejects.toThrow(
      "SQLITE_CANTOPEN",
    );

    expect(h.calls).not.toContain("loadRegistry");
    expect(h.startMcpServer).not.toHaveBeenCalled();
  });

  it("binds the documented default ports on loopback when no port env is set", async () => {
    vi.stubEnv("MCP_AUTH_TOKEN", "s3cret");
    vi.stubEnv("QR_SERVER_PORT", undefined);
    vi.stubEnv("UPLOAD_SERVER_PORT", undefined);
    vi.stubEnv("STREAM_SERVER_PORT", undefined);
    vi.stubEnv("QR_SERVER_HOST", undefined);
    vi.stubEnv("UPLOAD_SERVER_HOST", undefined);
    vi.stubEnv("STREAM_SERVER_HOST", undefined);
    vi.stubEnv("S3_ENABLED", "true");
    const listens: unknown[][] = [];
    vi.spyOn(net.Server.prototype, "listen").mockImplementation(function (
      this: net.Server,
      ...args: unknown[]
    ) {
      listens.push(args.slice(0, 2));
      queueMicrotask(() => this.emit("listening"));
      return this;
    } as never);

    await startServers({ mcpLogger: silent(), waLogger: silent() });

    expect(listens).toEqual([
      [39002, "127.0.0.1"],
      [39003, "127.0.0.1"],
      [39004, "127.0.0.1"],
    ]);
  });

  it("honours QR_SERVER_HOST / UPLOAD_SERVER_HOST / STREAM_SERVER_HOST", async () => {
    vi.stubEnv("MCP_AUTH_TOKEN", "s3cret");
    vi.stubEnv("S3_ENABLED", "true");
    vi.stubEnv("QR_SERVER_HOST", "0.0.0.0");
    vi.stubEnv("UPLOAD_SERVER_HOST", "127.0.0.2");
    vi.stubEnv("STREAM_SERVER_HOST", "127.0.0.3");

    running = await startServers({ mcpLogger: silent(), waLogger: silent() });

    expect((running.qr.address() as net.AddressInfo).address).toBe("0.0.0.0");
    expect(((running.upload as Server).address() as net.AddressInfo).address).toBe("127.0.0.2");
    expect((running.stream.address() as net.AddressInfo).address).toBe("127.0.0.3");
  });

  it("keeps going, logging the error, when a side server cannot bind its port", async () => {
    const taken = net.createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    vi.stubEnv("QR_SERVER_PORT", String(portOf(taken)));
    const mcpLogger = silent();
    const errorLog = vi.spyOn(mcpLogger, "error");

    try {
      running = await startServers({ mcpLogger, waLogger: silent() });

      expect(running.qr.listening).toBe(false);
      expect(running.stream.listening).toBe(true);
      expect(errorLog).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise<void>((resolve) => taken.close(() => resolve()));
    }
  });

  describe("hub unlink route", () => {
    const SECRET = "hub-secret-0123456789abcdef-0123456789";
    const unlink = (r: RunningServers, authorization?: string) =>
      fetch(`http://127.0.0.1:${portOf(r.qr)}/internal/unlink`, {
        method: "POST",
        headers: authorization === undefined ? {} : { authorization },
      });
    const fakeSocket = () => {
      const logout = vi.fn(async () => undefined);
      h.socketState.socket = { logout } as unknown as typeof h.socketState.socket;
      return logout;
    };

    it.each([
      ["unset", undefined],
      ["empty", ""],
    ])("does not exist when HUB_INSTANCE_SECRET is %s", async (_name, value) => {
      if (value !== undefined) vi.stubEnv("HUB_INSTANCE_SECRET", value);
      const logout = fakeSocket();

      running = await startServers({ mcpLogger: silent(), waLogger: silent() });

      expect((await unlink(running, `Bearer ${SECRET}`)).status).toBe(404);
      expect(logout).not.toHaveBeenCalled();
    });

    it("does not exist for a 31-character secret, warns once without the value, and still starts", async () => {
      const short = "q".repeat(31);
      vi.stubEnv("HUB_INSTANCE_SECRET", short);
      const logout = fakeSocket();
      const { logger, lines } = recordingLogger("warn");

      running = await startServers({ mcpLogger: logger, waLogger: silent() });

      expect((await unlink(running, `Bearer ${short}`)).status).toBe(404);
      expect(logout).not.toHaveBeenCalled();
      const warnings = lines.filter((line) => line.includes("HUB_INSTANCE_SECRET"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).not.toContain("qqqq");
    });

    it("refuses a missing or wrong bearer with 401 and never touches the socket", async () => {
      vi.stubEnv("HUB_INSTANCE_SECRET", SECRET);
      const logout = fakeSocket();
      running = await startServers({ mcpLogger: silent(), waLogger: silent() });

      for (const header of [undefined, "Bearer wrong", `Bearer ${SECRET.slice(1)}`]) {
        const res = await unlink(running, header);
        expect(res.status).toBe(401);
        expect(await res.text()).toBe("");
      }
      expect(logout).not.toHaveBeenCalled();
    });

    it("runs the very logout the MCP tool runs, once, and says the number was unlinked", async () => {
      vi.stubEnv("HUB_INSTANCE_SECRET", SECRET);
      const logout = fakeSocket();
      running = await startServers({ mcpLogger: silent(), waLogger: silent() });

      const res = await unlink(running, `Bearer ${SECRET}`);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ unlinked: true });
      expect(logout).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["says the number was not connected when there is no socket", null, 200, false],
      [
        "answers 502 when the logout itself fails",
        {
          logout: async () => {
            throw new Error("boom");
          },
        },
        502,
        false,
      ],
    ])("%s", async (_name, socket, status, unlinked) => {
      vi.stubEnv("HUB_INSTANCE_SECRET", SECRET);
      h.socketState.socket = socket as typeof h.socketState.socket;
      running = await startServers({ mcpLogger: silent(), waLogger: silent() });

      const res = await unlink(running, `Bearer ${SECRET}`);

      expect([res.status, await res.json()]).toEqual([status, { unlinked }]);
    });
  });

  describe("hub media routes", () => {
    const SECRET = "hub-secret-0123456789abcdef-0123456789";
    const headers = { authorization: `Bearer ${SECRET}` };
    const at = (r: RunningServers, route: string) => `http://127.0.0.1:${portOf(r.qr)}${route}`;

    it("do not exist without a hub secret", async () => {
      running = await startServers({ mcpLogger: silent(), waLogger: silent() });

      expect((await fetch(at(running, "/internal/media"), { headers })).status).toBe(404);
    });

    it.each([
      ["true", 200],
      [undefined, 502],
    ])("delete only with a store (S3_ENABLED=%s)", async (s3, status) => {
      vi.stubEnv("HUB_INSTANCE_SECRET", SECRET);
      vi.stubEnv("MCP_AUTH_TOKEN", "s3cret");
      vi.stubEnv("S3_ENABLED", s3);
      running = await startServers({ mcpLogger: silent(), waLogger: silent() });

      const res = await fetch(at(running, "/internal/media/chat/delete"), {
        method: "POST",
        headers,
        body: JSON.stringify({ id: "x", files: 1, bytes: 100 }),
      });

      expect(res.status).toBe(status);
    });

    it("answer with the autosave and transcription settings, and wake the caller's autosaver", async () => {
      vi.stubEnv("HUB_INSTANCE_SECRET", SECRET);
      vi.stubEnv("MCP_AUTH_TOKEN", "s3cret");
      vi.stubEnv("S3_ENABLED", "true");
      vi.stubEnv("MEDIA_AUTOSAVE", undefined);
      vi.stubEnv("AUDIO_AUTOTRANSCRIBE", undefined);
      vi.stubEnv("AUDIO_AUTOTRANSCRIBE_MAX_HOURS", "2");
      vi.stubEnv("AUDIO_PROVIDER", undefined);
      vi.stubEnv("OPENROUTER_API_KEY", "test-key");
      const onMediaSwitchedOn = vi.fn();
      running = await startServers({ mcpLogger: silent(), waLogger: silent(), onMediaSwitchedOn });

      const list = await (await fetch(at(running, "/internal/media"), { headers })).json();
      const res = await fetch(at(running, "/internal/media/chat"), {
        method: "POST",
        headers,
        body: JSON.stringify({ id: "x", save: true }),
      });

      expect(list).toMatchObject({
        autosave: true,
        transcription: { enabled: true, max_seconds: 7200 },
      });
      expect(res.status).toBe(200);
      expect(onMediaSwitchedOn).toHaveBeenCalledTimes(1);
    });
  });
});

describe("main.ts startup order", () => {
  it("starts the servers (MCP handshake first) before it connects to WhatsApp", () => {
    const main = fs.readFileSync(path.join(import.meta.dirname, "..", "main.ts"), "utf8");

    const servers = main.indexOf("await startServers(");
    const connect = main.indexOf("startWhatsAppConnection(waLogger)");

    expect(servers).toBeGreaterThan(-1);
    expect(connect).toBeGreaterThan(servers);
  });
});

describe("createAppLoggers", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-mcp-loggers-"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // pino.destination(path) opens and writes asynchronously, so assertions poll the file.
  const logText = (d: string, file: string): string => {
    try {
      return fs.readFileSync(path.join(d, file), "utf8");
    } catch {
      return "";
    }
  };

  it("creates the data dir (including parents) and writes each logger to its own file", async () => {
    const nested = path.join(dir, "a", "b");

    const { waLogger, mcpLogger } = createAppLoggers(nested);
    waLogger.info("hello-wa");
    mcpLogger.info("hello-mcp");

    await vi.waitFor(() => {
      expect(logText(nested, "wa-logs.txt")).toContain("hello-wa");
      expect(logText(nested, "mcp-logs.txt")).toContain("hello-mcp");
    });
    expect(logText(nested, "wa-logs.txt")).not.toContain("hello-mcp");
    expect(logText(nested, "mcp-logs.txt")).not.toContain("hello-wa");
  });

  it("writes ISO timestamps", async () => {
    const { waLogger, mcpLogger } = createAppLoggers(dir);
    waLogger.info("stamped");
    mcpLogger.info("stamped");

    await vi.waitFor(() => expect(logText(dir, "wa-logs.txt")).toContain("stamped"));
    await vi.waitFor(() => expect(logText(dir, "mcp-logs.txt")).toContain("stamped"));
    const line = JSON.parse(logText(dir, "wa-logs.txt").trim());
    expect(line.time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it("honours LOG_LEVEL", async () => {
    vi.stubEnv("LOG_LEVEL", "warn");
    const { waLogger, mcpLogger } = createAppLoggers(dir);

    waLogger.info("quiet-info");
    waLogger.warn("loud-warn");
    mcpLogger.warn("loud-warn");

    await vi.waitFor(() => expect(logText(dir, "wa-logs.txt")).toContain("loud-warn"));
    await vi.waitFor(() => expect(logText(dir, "mcp-logs.txt")).toContain("loud-warn"));
    expect(logText(dir, "wa-logs.txt")).not.toContain("quiet-info");
  });

  it("defaults to the info level when LOG_LEVEL is unset", async () => {
    vi.stubEnv("LOG_LEVEL", undefined);
    const { waLogger, mcpLogger } = createAppLoggers(dir);

    waLogger.info("default-info");
    waLogger.debug("default-debug");
    mcpLogger.info("default-info");

    await vi.waitFor(() => expect(logText(dir, "wa-logs.txt")).toContain("default-info"));
    await vi.waitFor(() => expect(logText(dir, "mcp-logs.txt")).toContain("default-info"));
    expect(logText(dir, "wa-logs.txt")).not.toContain("default-debug");
  });
});
