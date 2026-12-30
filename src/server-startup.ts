import fs from "node:fs";
import type { Server } from "node:http";
import pino, { type Logger } from "pino";
import { executeLogout } from "./actions.ts";
import { appKeysFile, createAppKeys } from "./app-keys.ts";
import { readAudioAutotranscribeEnv } from "./audio-autotranscribe.ts";
import { initializeDatabase, setDatabaseLogger } from "./database.ts";
import * as mediaData from "./db/media-chats.ts";
import { readHubInstanceSecret } from "./hub-instance-secret.ts";
import { readInstanceIdentity } from "./instance-identity.ts";
import { assertListenersGuarded, readAuthToken } from "./listener-auth.ts";
import { startMcpServer } from "./mcp.ts";
import { readMediaAutosaveEnv } from "./media-autosave.ts";
import { createQrServer } from "./qr-server.ts";
import { ensureBucketReady, putUpload } from "./storage.ts";
import { createStreamServer } from "./stream/server.ts";
import { streamTokens } from "./stream/token.ts";
import { createUploadServer } from "./upload-server.ts";
import { loadRegistry } from "./webhooks/registry.ts";
import { getConnectionState, socketState, transcribeMediaMessage } from "./whatsapp.ts";

/**
 * Everything the process starts BEFORE it connects to WhatsApp: database, webhook
 * registry, S3 bucket, the MCP server and the three side HTTP servers. `main.ts` calls
 * {@link startServers} and only then starts the watchdog and the WhatsApp connection.
 *
 * It lives in its own module so the e2e suite (`e2e/`) can boot the real servers without a
 * Baileys socket. It must never import or call `startWhatsAppConnection`: a connection is a
 * third-party reach-out with an account-restriction risk (docs/account-restrictions.md).
 */

export interface AppLoggers {
  waLogger: Logger;
  mcpLogger: Logger;
}

/** Creates `dataDir` (and parents) and one pino logger writing to a file in it per concern. */
export function createAppLoggers(dataDir: string): AppLoggers {
  fs.mkdirSync(dataDir, { recursive: true });
  const create = (filename: string): Logger =>
    pino(
      {
        level: process.env.LOG_LEVEL || "info",
        timestamp: pino.stdTimeFunctions.isoTime,
      },
      pino.destination(`${dataDir}/${filename}`),
    );
  return { waLogger: create("wa-logs.txt"), mcpLogger: create("mcp-logs.txt") };
}

export interface StartServersDeps {
  mcpLogger: Logger;
  waLogger: Logger;
  /** A chat was switched to save its media: wake the autosaver, which the caller owns. */
  onMediaSwitchedOn?: () => void;
  /** Asked of the autosaver, which the caller owns: the largest file the disk takes now. */
  largestMediaThatFits?: () => number;
}

export interface RunningServers {
  /** `/health`, `/live`, `/qr.png` and, with a hub secret, `POST /internal/unlink`. */
  qr: Server;
  /** `POST /upload`; `null` unless `S3_ENABLED=true`. */
  upload: Server | null;
  /** `follow_chat` WebSocket stream. */
  stream: Server;
}

/**
 * Resolves once each side server is listening, or has failed to bind: a taken port is
 * logged and does not stop the process (same as the original non-blocking `listen`).
 */
function listen(
  server: Server,
  label: string,
  host: string,
  port: number,
  mcpLogger: Logger,
): Promise<void> {
  return new Promise((resolve) => {
    server.once("listening", () => {
      mcpLogger.info({ address: server.address() }, `${label} listening`);
      resolve();
    });
    server.on("error", (err) => {
      mcpLogger.error({ err }, `${label} error`);
      resolve();
    });
    server.listen(port, host);
  });
}

/**
 * Rejects when the database, S3 bucket or MCP server cannot start; the caller decides
 * whether that is fatal. Order is load-bearing: the MCP server starts before any side
 * server, and nothing here touches WhatsApp.
 */
export async function startServers(deps: StartServersDeps): Promise<RunningServers> {
  const { mcpLogger, waLogger } = deps;
  const s3Enabled = process.env.S3_ENABLED === "true";

  // No network listener opens without a token: refused here, before anything starts.
  assertListenersGuarded();

  // Set database logger before any database operations
  setDatabaseLogger(waLogger);

  mcpLogger.info("Initializing database...");
  initializeDatabase();
  mcpLogger.info("Database initialized successfully.");

  // Which WhatsApp line this instance is (`INSTANCE_LABEL`); read once, handed to everything
  // that shows it. `null` leaves every output exactly as it was.
  const identity = readInstanceIdentity();

  // Hydrate webhook subscriptions before the WhatsApp connection emits, so
  // inbound messages match against the persisted set on the very first upsert.
  loadRegistry();

  if (s3Enabled) {
    mcpLogger.info("Ensuring S3 bucket is ready...");
    await ensureBucketReady();
    mcpLogger.info("S3 bucket ready.");
  }

  // The hub's buttons (unlink, connected apps) reach this instance only when it holds the shared
  // secret. A short secret is warned about and ignored, never fatal: refusing to start would take
  // a number down.
  const hubSecret = readHubInstanceSecret(process.env, mcpLogger);

  // One key per connected app, so the line's own token never has to be handed out.
  const appKeys = createAppKeys({
    file: appKeysFile(),
    onUnreadable: (reason) =>
      mcpLogger.error(`${reason}: no app key works until it is fixed or removed`),
  });

  // Start MCP server FIRST — stdio handshake must complete before any async network I/O
  mcpLogger.info("Starting MCP server...");
  const { oauthRequests } = await startMcpServer(mcpLogger, waLogger, identity, {
    appKeys,
    hubApproval: hubSecret !== null,
  });
  mcpLogger.info("MCP Server started and listening.");

  const autosave = readMediaAutosaveEnv(process.env);
  const transcription = readAudioAutotranscribeEnv(process.env);

  // QR status server — port 39002 by default. It has no page: the hub shows the QR.
  const qr = createQrServer(waLogger, getConnectionState, {
    identity,
    pairedUserId: () => socketState.socket?.user?.id,
    unlink: hubSecret
      ? {
          secret: hubSecret,
          // The same logout the MCP `logout` tool runs. It reports in words, so "logged out"
          // is what separates a number that was unlinked from one that was not connected.
          run: async () => /^logged out/i.test(await executeLogout()),
        }
      : null,
    apps: hubSecret ? { secret: hubSecret, keys: appKeys, requests: oauthRequests } : null,
    media: hubSecret
      ? {
          secret: hubSecret,
          data: mediaData,
          autosave: autosave.enabled,
          maxBytes: autosave.maxBytes,
          storeOn: s3Enabled,
          transcription: {
            enabled: transcription.enabled,
            maxSeconds: transcription.maxHours * 3600,
          },
          onSwitchedOn: deps.onMediaSwitchedOn ?? (() => {}),
          ...(deps.largestMediaThatFits ? { largestThatFits: deps.largestMediaThatFits } : {}),
        }
      : null,
  });

  // Upload server — only if S3 plane is enabled. Lets agents POST host-disk files and
  // get a public URL to pass to send_file.
  const upload = s3Enabled
    ? createUploadServer(waLogger, {
        putUpload,
        authToken: readAuthToken(),
        acceptsAppKey: (key) => appKeys.verify(key),
      })
    : null;

  // follow_chat WebSocket stream server — port 39004 by default. Backs the `follow_chat`
  // tool: an interactive agent attaches the returned wss URL to its harness background
  // monitor and is woken per message.
  const stream = createStreamServer({
    logger: waLogger,
    tokens: streamTokens,
    // Bound to the WA logger; downloads + Whisper-transcribes an inbound voice
    // note on demand for streams whose token opted into transcription.
    transcribe: (msg) => transcribeMediaMessage(msg, waLogger),
  });

  await Promise.all([
    listen(
      qr,
      "QR web server",
      process.env.QR_SERVER_HOST ?? "127.0.0.1",
      Number(process.env.QR_SERVER_PORT ?? 39002),
      mcpLogger,
    ),
    upload
      ? listen(
          upload,
          "Upload server",
          process.env.UPLOAD_SERVER_HOST ?? "127.0.0.1",
          Number(process.env.UPLOAD_SERVER_PORT ?? 39003),
          mcpLogger,
        )
      : Promise.resolve(),
    listen(
      stream,
      "follow_chat stream server",
      process.env.STREAM_SERVER_HOST ?? "127.0.0.1",
      Number(process.env.STREAM_SERVER_PORT ?? 39004),
      mcpLogger,
    ),
  ]);

  return { qr, upload, stream };
}
