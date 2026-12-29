import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, expect, it, vi } from "vitest";
import { downloadMedia, socketState } from "../whatsapp.ts";

// The real baileys-client and Baileys run here; only the network and the socket are fake.
const request = {
  logger: pino({ level: "silent" }),
  mediaKey: Buffer.alloc(32, 1).toString("base64"),
  directPath: "/v/expired",
  mediaUrl: null,
  mediaType: "ptt" as const,
  mimetype: "audio/ogg",
  chatJid: "111@lid",
  messageId: "m1",
  fromMe: false,
  path: path.join(tmpdir(), "wa-never-written"),
};

afterEach(() => {
  vi.unstubAllGlobals();
  socketState.socket = null;
});

function expiredFile() {
  const updateMediaMessage = vi.fn().mockRejectedValue(new Error("the phone was asked"));
  socketState.socket = { updateMediaMessage } as never;
  vi.stubGlobal("fetch", async () => new Response("", { status: 410 }));
  return updateMediaMessage;
}

it("reports an expired file with its status, without asking the phone, when told not to", async () => {
  const updateMediaMessage = expiredFile();
  await expect(downloadMedia({ ...request, askPhone: false })).rejects.toMatchObject({
    output: { statusCode: 410 },
  });
  expect(updateMediaMessage).not.toHaveBeenCalled();
});

it("asks the phone otherwise", async () => {
  const updateMediaMessage = expiredFile();
  await expect(downloadMedia(request)).rejects.toThrow("the phone was asked");
  expect(updateMediaMessage).toHaveBeenCalledOnce();
});
