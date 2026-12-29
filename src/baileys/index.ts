export { startConnection } from "./connection.ts";
export { handleConnectionClose } from "./connection-handler.ts";
export { createEventDispatcher } from "./event-dispatcher.ts";
export { makeLidResolver } from "./lid.ts";
export { downloadMedia } from "./media.ts";
export { defaultMediaRefreshAdapter } from "./media-refresh.ts";
export { downloadMediaToFile } from "./media-to-file.ts";
export { extractMessageContent } from "./message-content.ts";
export {
  DEFAULT_ATTEMPT_TIMEOUT_MS,
  defaultReconnectionStrategy,
} from "./reconnection-strategy.ts";
export { sendMediaMessage, sendTextMessage } from "./sender.ts";
export { classifySenderError } from "./sender-errors.ts";
export type {
  BaileysClientConfig,
  BaileysClientHooks,
  Chat,
  ConnectionCloseDeps,
  ConnectionState,
  ConnectionStatus,
  Contact,
  DownloadMediaParams,
  DownloadMediaToFileOptions,
  EventDispatcherDeps,
  LidResolver,
  MediaInfo,
  MediaRefreshAdapter,
  MediaRefreshContext,
  MediaType,
  MessageContent,
  MessageContentExtractor,
  ParsedMessage,
  ReconnectionStrategy,
  SenderErrorKind,
  SendResult,
  SocketState,
  WAMessage,
  WAMessageUpdate,
  WhatsAppSocket,
} from "./types.ts";
export {
  extractMediaInfo,
  generateAsciiQR,
  isGroupJid,
  isLidJid,
  mimetypeToExtension,
  normalizeJid,
  parseMessage,
  phoneToJid,
} from "./utils.ts";
