import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BaileysClientConfig, ConnectionState } from "../../baileys/types.ts";

// Capture the callback passed to sock.ev.process()
type EventProcessor = (events: Record<string, any>) => Promise<void>;
let capturedProcessor: EventProcessor;

const mockSaveCreds = vi.fn();
const mockSock = {
  ev: {
    process: vi.fn((cb: EventProcessor) => {
      capturedProcessor = cb;
    }),
  },
  user: { id: "123@s.whatsapp.net", name: "TestUser" },
  groupFetchAllParticipating: vi.fn().mockResolvedValue({}),
};

vi.mock("@whiskeysockets/baileys", () => ({
  DisconnectReason: { loggedOut: 401 },
  fetchLatestBaileysVersion: vi.fn().mockResolvedValue({
    version: [2, 2413, 1],
    isLatest: true,
  }),
  isJidGroup: vi.fn(),
  makeCacheableSignalKeyStore: vi.fn().mockReturnValue({}),
  makeWASocket: vi.fn().mockReturnValue(mockSock),
  useMultiFileAuthState: vi.fn().mockResolvedValue({
    state: { creds: {}, keys: {} },
    saveCreds: mockSaveCreds,
  }),
}));

vi.mock("../../baileys/wa-version.ts", () => ({
  resolveWaVersion: vi.fn().mockResolvedValue({ version: [2, 2413, 1], source: "live" }),
}));

vi.mock("p-retry", () => ({
  default: vi.fn(),
}));

vi.mock("../../baileys/connection-handler.ts", () => ({
  handleConnectionClose: vi.fn(),
}));

vi.mock("../../baileys/utils.ts", () => ({
  generateAsciiQR: vi.fn().mockResolvedValue("ascii-qr"),
}));

describe("connection event processing", () => {
  let config: BaileysClientConfig;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    config = {
      authDir: "/tmp/test-auth",
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      } as any,
      hooks: {
        onDisconnected: vi.fn(),
      },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function initConnection(): Promise<{
    processEvents: EventProcessor;
    connectionState: ConnectionState;
  }> {
    const { startConnection } = await import("../../baileys/connection.ts");
    const result = await startConnection(config);
    return { processEvents: capturedProcessor, connectionState: result.connectionState };
  }

  it("skips saveCreds when event batch contains a logout disconnect", async () => {
    const { processEvents } = await initConnection();

    await processEvents({
      "connection.update": {
        connection: "close",
        lastDisconnect: {
          error: { output: { statusCode: 401 } },
        },
      },
      "creds.update": {},
    });

    expect(mockSaveCreds).not.toHaveBeenCalled();
  });

  it("calls saveCreds when event batch has creds.update without connection close", async () => {
    const { processEvents } = await initConnection();

    await processEvents({
      "creds.update": {},
    });

    expect(mockSaveCreds).toHaveBeenCalledTimes(1);
  });

  it("calls saveCreds when event batch has a non-logout close", async () => {
    const { processEvents } = await initConnection();

    await processEvents({
      "connection.update": {
        connection: "close",
        lastDisconnect: {
          error: { output: { statusCode: 500 } },
        },
      },
      "creds.update": {},
    });

    expect(mockSaveCreds).toHaveBeenCalledTimes(1);
  });

  it('sets status to "syncing" after connection open (not "connected")', async () => {
    const { processEvents, connectionState } = await initConnection();

    await processEvents({
      "connection.update": { connection: "open" },
    });

    expect(connectionState.status).toBe("syncing");
  });

  it("populates connectionState.user with sock.user.name on connection.open", async () => {
    mockSock.user = { id: "553188887777@s.whatsapp.net", name: "TestUser" };
    const { processEvents, connectionState } = await initConnection();

    await processEvents({
      "connection.update": { connection: "open" },
    });

    expect(connectionState.user).toBe("TestUser");
  });

  it("falls back to JID phone portion when sock.user.name is undefined on first open", async () => {
    mockSock.user = { id: "553188887777:11@s.whatsapp.net", name: undefined as any };
    const { processEvents, connectionState } = await initConnection();

    await processEvents({
      "connection.update": { connection: "open" },
    });

    // Bug this prevents: qr-server showed "Linked as ?" because user stayed null
    // Fallback strips device-number (":11") and suffix ("@s.whatsapp.net").
    expect(connectionState.user).toBe("553188887777");
  });

  it("upgrades connectionState.user on creds.update once sock.user.name appears", async () => {
    mockSock.user = { id: "553188887777:11@s.whatsapp.net", name: undefined as any };
    const { processEvents, connectionState } = await initConnection();

    await processEvents({
      "connection.update": { connection: "open" },
    });
    expect(connectionState.user).toBe("553188887777");

    // Baileys later populates name via creds update
    mockSock.user = { id: "553188887777:11@s.whatsapp.net", name: "Alice" };

    await processEvents({
      "creds.update": {},
    });

    expect(connectionState.user).toBe("Alice");
  });

  it('promotes to "connected" when messaging-history.set fires with isLatest: true', async () => {
    const { processEvents, connectionState } = await initConnection();

    await processEvents({
      "connection.update": { connection: "open" },
    });
    expect(connectionState.status).toBe("syncing");

    await processEvents({
      "messaging-history.set": { chats: [], contacts: [], messages: [], isLatest: true },
    });

    expect(connectionState.status).toBe("connected");
  });

  it('stays "syncing" when messaging-history.set fires with isLatest: false', async () => {
    const { processEvents, connectionState } = await initConnection();

    await processEvents({
      "connection.update": { connection: "open" },
    });

    await processEvents({
      "messaging-history.set": { chats: [], contacts: [], messages: [], isLatest: false },
    });

    expect(connectionState.status).toBe("syncing");
  });

  it("fires onReady hook when history sync completes", async () => {
    const onReady = vi.fn();
    config.hooks = { ...config.hooks, onReady };
    const { processEvents } = await initConnection();

    await processEvents({
      "connection.update": { connection: "open" },
    });

    expect(onReady).not.toHaveBeenCalled();

    await processEvents({
      "messaging-history.set": { chats: [], contacts: [], messages: [], isLatest: true },
    });

    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it("syncs group metadata after history sync, not on connection open", async () => {
    const { processEvents } = await initConnection();

    await processEvents({
      "connection.update": { connection: "open" },
    });
    expect(mockSock.groupFetchAllParticipating).not.toHaveBeenCalled();

    await processEvents({
      "messaging-history.set": { chats: [], contacts: [], messages: [], isLatest: true },
    });
    expect(mockSock.groupFetchAllParticipating).toHaveBeenCalledTimes(1);
  });

  it('promotes to "connected" via inactivity timeout if isLatest never fires', async () => {
    config.historySyncInactivityTimeoutMs = 5_000;
    const onReady = vi.fn();
    config.hooks = { ...config.hooks, onReady };
    const { processEvents, connectionState } = await initConnection();

    await processEvents({
      "connection.update": { connection: "open" },
    });
    expect(connectionState.status).toBe("syncing");

    vi.advanceTimersByTime(5_000);

    expect(connectionState.status).toBe("connected");
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it("cancels inactivity timeout when isLatest fires before timeout", async () => {
    config.historySyncInactivityTimeoutMs = 5_000;
    const onReady = vi.fn();
    config.hooks = { ...config.hooks, onReady };
    const { processEvents, connectionState } = await initConnection();

    await processEvents({
      "connection.update": { connection: "open" },
    });

    await processEvents({
      "messaging-history.set": { chats: [], contacts: [], messages: [], isLatest: true },
    });
    expect(onReady).toHaveBeenCalledTimes(1);

    // Advance past the timeout — onReady should NOT fire again
    vi.advanceTimersByTime(5_000);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(connectionState.status).toBe("connected");
  });

  it("passes isLatest through to onHistorySync hook", async () => {
    const onHistorySync = vi.fn();
    config.hooks = { ...config.hooks, onHistorySync };
    const { processEvents } = await initConnection();

    await processEvents({
      "connection.update": { connection: "open" },
    });

    await processEvents({
      "messaging-history.set": { chats: [], contacts: [], messages: [], isLatest: false },
    });
    expect(onHistorySync).toHaveBeenCalledWith(expect.objectContaining({ isLatest: false }));

    await processEvents({
      "messaging-history.set": { chats: [], contacts: [], messages: [], isLatest: true },
    });
    expect(onHistorySync).toHaveBeenCalledWith(expect.objectContaining({ isLatest: true }));
  });

  it("forwards lid-mapping.update events to the onLidMapping hook", async () => {
    const onLidMapping = vi.fn();
    config.hooks = { ...config.hooks, onLidMapping };
    const { processEvents } = await initConnection();

    await processEvents({
      "lid-mapping.update": {
        lid: "11122233344455@lid",
        pn: "555177776666@s.whatsapp.net",
      },
    });

    expect(onLidMapping).toHaveBeenCalledWith({
      lid: "11122233344455@lid",
      pn: "555177776666@s.whatsapp.net",
    });
  });

  it("resets inactivity timeout on each history sync batch", async () => {
    config.historySyncInactivityTimeoutMs = 5_000;
    const onReady = vi.fn();
    config.hooks = { ...config.hooks, onReady };
    const { processEvents, connectionState } = await initConnection();

    await processEvents({
      "connection.update": { connection: "open" },
    });
    expect(connectionState.status).toBe("syncing");

    // First batch at t=0
    await processEvents({
      "messaging-history.set": {
        chats: [{ id: "a" }],
        contacts: [],
        messages: [],
        isLatest: false,
      },
    });

    // Advance 4s (just before timeout) — still syncing
    vi.advanceTimersByTime(4_000);
    expect(connectionState.status).toBe("syncing");

    // Second batch at t=4s resets the timer
    await processEvents({
      "messaging-history.set": {
        chats: [],
        contacts: [{ id: "b" }],
        messages: [],
        isLatest: false,
      },
    });

    // Advance another 4s (t=8s, but only 4s since last batch) — still syncing
    vi.advanceTimersByTime(4_000);
    expect(connectionState.status).toBe("syncing");

    // Advance past the inactivity timeout (5s since last batch)
    vi.advanceTimersByTime(1_000);
    expect(connectionState.status).toBe("connected");
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it("tracks sync progress across batches", async () => {
    const { processEvents, connectionState } = await initConnection();

    await processEvents({
      "connection.update": { connection: "open" },
    });

    expect(connectionState.syncProgress).toEqual({
      chats: 0,
      contacts: 0,
      messages: 0,
      lastBatchAt: null,
    });

    await processEvents({
      "messaging-history.set": {
        chats: [{ id: "c1" }, { id: "c2" }],
        contacts: [{ id: "ct1" }],
        messages: [{ key: { id: "m1" } }, { key: { id: "m2" } }, { key: { id: "m3" } }],
        isLatest: false,
      },
    });

    expect(connectionState.syncProgress.chats).toBe(2);
    expect(connectionState.syncProgress.contacts).toBe(1);
    expect(connectionState.syncProgress.messages).toBe(3);
    expect(connectionState.syncProgress.lastBatchAt).toBeInstanceOf(Date);

    await processEvents({
      "messaging-history.set": {
        chats: [{ id: "c3" }],
        contacts: [],
        messages: [{ key: { id: "m4" } }],
        isLatest: true,
      },
    });

    expect(connectionState.syncProgress.chats).toBe(3);
    expect(connectionState.syncProgress.contacts).toBe(1);
    expect(connectionState.syncProgress.messages).toBe(4);
  });

  it("passes syncFullHistory: true to makeWASocket by default", async () => {
    const { makeWASocket } = await import("@whiskeysockets/baileys");
    await initConnection();
    expect(makeWASocket).toHaveBeenCalledWith(expect.objectContaining({ syncFullHistory: true }));
  });

  it("passes syncFullHistory: false when explicitly configured", async () => {
    config.syncFullHistory = false;
    const { makeWASocket } = await import("@whiskeysockets/baileys");
    await initConnection();
    expect(makeWASocket).toHaveBeenCalledWith(expect.objectContaining({ syncFullHistory: false }));
  });

  it("passes generateHighQualityLinkPreview: true to makeWASocket by default", async () => {
    const { makeWASocket } = await import("@whiskeysockets/baileys");
    await initConnection();
    expect(makeWASocket).toHaveBeenCalledWith(
      expect.objectContaining({ generateHighQualityLinkPreview: true }),
    );
  });

  it("passes generateHighQualityLinkPreview: false when explicitly configured", async () => {
    config.generateHighQualityLinkPreview = false;
    const { makeWASocket } = await import("@whiskeysockets/baileys");
    await initConnection();
    expect(makeWASocket).toHaveBeenCalledWith(
      expect.objectContaining({ generateHighQualityLinkPreview: false }),
    );
  });

  it.each([
    {
      name: "the inactivity value over the older one",
      inactivity: 5_000,
      older: 9_000,
      expected: 5_000,
    },
    {
      name: "the older historySyncTimeoutMs without an inactivity value",
      inactivity: undefined,
      older: 9_000,
      expected: 9_000,
    },
    { name: "60 s when neither is set", inactivity: undefined, older: undefined, expected: 60_000 },
  ])("waits for $name before promoting to connected", async ({ inactivity, older, expected }) => {
    config.historySyncInactivityTimeoutMs = inactivity;
    config.historySyncTimeoutMs = older;
    const { processEvents, connectionState } = await initConnection();

    await processEvents({
      "connection.update": { connection: "open" },
    });

    vi.advanceTimersByTime(expected - 1);
    expect(connectionState.status).toBe("syncing");
    vi.advanceTimersByTime(1);
    expect(connectionState.status).toBe("connected");
  });

  it("defaults shouldSyncHistoryMessage to accept FULL history syncs", async () => {
    // Regression guard for the rc.9 → rc13 upgrade. Baileys changed this
    // default out from under us:
    //   rc.9  → `() => true`                       (accepts every sync type)
    //   rc13  → `({syncType}) => syncType !== FULL` (silently drops FULL)
    // We never set the option, so inheriting rc13's default would have quietly
    // ended full-history backfill — which search_messages and the reactive
    // monitoring cursor both depend on. Pass it explicitly rather than trust an
    // upstream default that has already moved once.
    const { makeWASocket } = await import("@whiskeysockets/baileys");
    await initConnection();
    const call = (makeWASocket as any).mock.calls[0][0];
    expect(typeof call.shouldSyncHistoryMessage).toBe("function");
    // syncType 2 === proto.HistorySync.HistorySyncType.FULL
    expect(call.shouldSyncHistoryMessage({ syncType: 2 })).toBe(true);
    expect(call.shouldSyncHistoryMessage({ syncType: 1 })).toBe(true);
  });

  it("forwards a caller-provided shouldSyncHistoryMessage unchanged", async () => {
    const predicate = vi.fn().mockReturnValue(false);
    config.shouldSyncHistoryMessage = predicate;
    const { makeWASocket } = await import("@whiskeysockets/baileys");
    await initConnection();
    expect(makeWASocket).toHaveBeenCalledWith(
      expect.objectContaining({ shouldSyncHistoryMessage: predicate }),
    );
  });

  it("defaults shouldIgnoreJid to a permissive (() => false) so groups flow", async () => {
    // Two-part regression:
    //   1. A previous default `(jid) => isJidGroup(jid)` silently NACKed every
    //      live group message at messages-recv.js:950 — group chats reached
    //      the DB only via history-sync backfill, which stopped covering
    //      groups after WhatsApp's LID rollout.
    //   2. Leaving the option `undefined` is *not* safe on Baileys rc.9: its
    //      `handleNotification` path calls `shouldIgnoreJid(...)` without an
    //      existence guard, so `undefined` triggers a TypeError reconnect loop.
    // Default to `() => false` (don't ignore anything) explicitly.
    const { makeWASocket } = await import("@whiskeysockets/baileys");
    await initConnection();
    const call = (makeWASocket as any).mock.calls[0][0];
    expect(typeof call.shouldIgnoreJid).toBe("function");
    expect(call.shouldIgnoreJid("123@g.us")).toBe(false);
    expect(call.shouldIgnoreJid("123@s.whatsapp.net")).toBe(false);
    expect(call.shouldIgnoreJid("123@lid")).toBe(false);
  });

  it("forwards a caller-provided shouldIgnoreJid unchanged", async () => {
    const predicate = vi.fn().mockReturnValue(false);
    config.shouldIgnoreJid = predicate;
    const { makeWASocket } = await import("@whiskeysockets/baileys");
    await initConnection();
    expect(makeWASocket).toHaveBeenCalledWith(
      expect.objectContaining({ shouldIgnoreJid: predicate }),
    );
  });

  it("resets sync progress on new connection", async () => {
    const { processEvents, connectionState } = await initConnection();

    await processEvents({
      "connection.update": { connection: "open" },
    });

    await processEvents({
      "messaging-history.set": {
        chats: [{ id: "c1" }],
        contacts: [{ id: "ct1" }],
        messages: [{ key: { id: "m1" } }],
        isLatest: true,
      },
    });

    expect(connectionState.syncProgress.chats).toBe(1);

    // Simulate reconnection
    await processEvents({
      "connection.update": { connection: "open" },
    });

    expect(connectionState.syncProgress).toEqual({
      chats: 0,
      contacts: 0,
      messages: 0,
      lastBatchAt: null,
    });
  });
});
