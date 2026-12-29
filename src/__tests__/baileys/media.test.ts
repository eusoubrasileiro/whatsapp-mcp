import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockDownload, mockGetUrlFromDirectPath } = vi.hoisted(() => ({
  mockDownload: vi.fn(),
  mockGetUrlFromDirectPath: vi.fn(),
}));

vi.mock("../../baileys/media-download.ts", () => ({ downloadMessageMedia: mockDownload }));
vi.mock("@whiskeysockets/baileys", () => ({ getUrlFromDirectPath: mockGetUrlFromDirectPath }));

import { downloadMedia } from "../../baileys/media.ts";
import type { DownloadMediaParams, MediaRefreshAdapter, MediaType } from "../../baileys/types.ts";

function createMockSocket(overrides: any = {}) {
  return {
    user: { id: "5511999999999@s.whatsapp.net", name: "Test" },
    updateMediaMessage: vi.fn(),
    ...overrides,
  } as any;
}

const mockLogger = {
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
  trace: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn().mockReturnThis(),
  level: "info",
} as any;

const baseParams: DownloadMediaParams = {
  mediaKey: Buffer.from("test-key").toString("base64"),
  directPath: "/v/t62/test-path",
  mediaUrl: "https://mmg.whatsapp.net/test-url",
  mediaType: "image",
  messageId: "msg-123",
  chatJid: "5511999999999@s.whatsapp.net",
  fromMe: false,
};

describe("downloadMedia", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns buffer on successful download", async () => {
    const expectedBuffer = Buffer.from("image-data");
    mockDownload.mockResolvedValue(expectedBuffer);

    const result = await downloadMedia(createMockSocket(), baseParams, mockLogger);

    expect(result).toEqual(expectedBuffer);
    expect(mockDownload).toHaveBeenCalledWith(
      expect.objectContaining({
        key: { remoteJid: baseParams.chatJid, id: baseParams.messageId, fromMe: false },
      }),
    );
  });

  it.each<[MediaType, string]>([
    ["image", "imageMessage"],
    ["video", "videoMessage"],
    ["audio", "audioMessage"],
    ["ptt", "audioMessage"],
    ["document", "documentMessage"],
    ["sticker", "stickerMessage"],
  ])("maps media type '%s' to message key '%s'", async (mediaType, expectedKey) => {
    mockDownload.mockResolvedValue(Buffer.from("data"));

    await downloadMedia(createMockSocket(), { ...baseParams, mediaType }, mockLogger);

    const call = mockDownload.mock.lastCall;
    const msg = call?.[0];
    expect(msg.message).toHaveProperty(expectedKey);
  });

  it("falls back to getUrlFromDirectPath when mediaUrl is null", async () => {
    mockGetUrlFromDirectPath.mockReturnValue("https://fallback-url.com/media");
    mockDownload.mockResolvedValue(Buffer.from("data"));

    await downloadMedia(createMockSocket(), { ...baseParams, mediaUrl: null }, mockLogger);

    expect(mockGetUrlFromDirectPath).toHaveBeenCalledWith(baseParams.directPath);
    const call = mockDownload.mock.lastCall;
    const msg = call?.[0];
    expect(msg.message.imageMessage.url).toBe("https://fallback-url.com/media");
  });

  it("uses provided mediaUrl when available", async () => {
    mockDownload.mockResolvedValue(Buffer.from("data"));

    await downloadMedia(createMockSocket(), baseParams, mockLogger);

    const call = mockDownload.mock.lastCall;
    const msg = call?.[0];
    expect(msg.message.imageMessage.url).toBe(baseParams.mediaUrl);
    expect(mockGetUrlFromDirectPath).not.toHaveBeenCalled();
  });

  it("retries with refreshed URL on initial failure", async () => {
    const refreshedMsg = { key: {}, message: { imageMessage: { url: "https://refreshed-url" } } };
    const socket = createMockSocket();
    socket.updateMediaMessage.mockResolvedValue(refreshedMsg);
    mockDownload
      .mockRejectedValueOnce(new Error("ETIMEDOUT"))
      .mockResolvedValueOnce(Buffer.from("refreshed-data"));

    const result = await downloadMedia(socket, baseParams, mockLogger);

    expect(result).toEqual(Buffer.from("refreshed-data"));
    expect(socket.updateMediaMessage).toHaveBeenCalledOnce();
    expect(mockDownload).toHaveBeenCalledTimes(2);
    // Second call should use the refreshed message
    expect(mockDownload.mock.calls[1][0]).toBe(refreshedMsg);
  });

  it("propagates error when retry also fails", async () => {
    const socket = createMockSocket();
    socket.updateMediaMessage.mockResolvedValue({ key: {}, message: {} });
    mockDownload
      .mockRejectedValueOnce(new Error("ECONNREFUSED"))
      .mockRejectedValueOnce(new Error("Retry also failed"));

    await expect(downloadMedia(socket, baseParams, mockLogger)).rejects.toThrow(
      "Retry also failed",
    );
  });

  it("does not call updateMediaMessage on success", async () => {
    const socket = createMockSocket();
    mockDownload.mockResolvedValue(Buffer.from("data"));

    await downloadMedia(socket, baseParams, mockLogger);

    expect(socket.updateMediaMessage).not.toHaveBeenCalled();
    expect(mockDownload).toHaveBeenCalledOnce();
  });

  it("delegates retry to a custom MediaRefreshAdapter when supplied", async () => {
    const socket = createMockSocket();
    const downloadError = new Error("ETIMEDOUT");
    mockDownload.mockRejectedValueOnce(downloadError);

    const customAdapter: MediaRefreshAdapter = {
      refreshAndRetry: vi.fn().mockResolvedValue(Buffer.from("from-adapter")),
    };

    const result = await downloadMedia(socket, baseParams, mockLogger, customAdapter);

    expect(result).toEqual(Buffer.from("from-adapter"));
    // The default inline retry path must NOT fire — adapter owns it.
    expect(socket.updateMediaMessage).not.toHaveBeenCalled();
    expect(customAdapter.refreshAndRetry).toHaveBeenCalledOnce();
    const [msg, ctx] = (customAdapter.refreshAndRetry as any).mock.calls[0];
    expect(msg.key.id).toBe(baseParams.messageId);
    expect(ctx).toMatchObject({
      socket,
      logger: mockLogger,
      messageId: baseParams.messageId,
      originalError: downloadError,
    });
  });

  it("does not invoke the custom adapter on a successful first download", async () => {
    const socket = createMockSocket();
    mockDownload.mockResolvedValue(Buffer.from("ok"));

    const customAdapter: MediaRefreshAdapter = {
      refreshAndRetry: vi.fn(),
    };

    const result = await downloadMedia(socket, baseParams, mockLogger, customAdapter);

    expect(result).toEqual(Buffer.from("ok"));
    expect(customAdapter.refreshAndRetry).not.toHaveBeenCalled();
  });

  it("sends the group participant in the key, so the phone can find the message", async () => {
    mockDownload.mockResolvedValue(Buffer.from("ok"));

    await downloadMedia(
      createMockSocket(),
      { ...baseParams, chatJid: "123@g.us", participant: "111@lid" },
      mockLogger,
    );

    expect(mockDownload.mock.calls[0][0].key).toStrictEqual({
      remoteJid: "123@g.us",
      id: "msg-123",
      fromMe: false,
      participant: "111@lid",
    });
  });
});
