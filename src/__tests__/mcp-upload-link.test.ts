import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sendWhatsAppMedia = vi.fn();

vi.mock("../whatsapp.ts", () => ({
  sendWhatsAppMessage: vi.fn(),
  sendWhatsAppMedia: (...args: unknown[]) => sendWhatsAppMedia(...args),
}));

vi.mock("../actions.ts", () => ({
  assertSocketActive: () => ({ onWhatsApp: vi.fn(), sendPresenceUpdate: vi.fn(), user: {} }),
}));

const { registerSendingTools } = await import("../mcp/tools/sending.ts");
const { uploadLinks, uploadLinkToken } = await import("../upload-links.ts");
const { resetAckBus } = await import("../ack-bus.ts");
const { resetSendPacer } = await import("../send-pacer.ts");

const UPLOAD = "https://wa.example.com/empresa/upload";
const ENV: Record<string, string> = {
  S3_ENABLED: "true",
  UPLOAD_PUBLIC_URL: UPLOAD,
  SEND_ACK_WAIT_MS: "5",
  SEND_PRESEND_CHECK: "false",
  SEND_COLD_CONTACT_GUARD: "false",
  SEND_RATE_LIMIT_ENABLED: "false",
  SEND_SIMULATE_TYPING: "false",
};

type Tool = {
  name: string;
  description: string;
  execute: (args: never) => Promise<string>;
};

/** The sending tools by name, as a stub registrar receives them. */
function tools(): Record<string, Tool> {
  const found = new Map<string, Tool>();
  const silent = pino({ level: "silent" });
  const registrar = {
    addTool: (tool: Tool) => {
      found.set(tool.name, tool);
    },
  };
  registerSendingTools(registrar as never, { mcpLogger: silent, waLogger: silent });
  return Object.fromEntries(found);
}

beforeEach(() => {
  for (const [key, value] of Object.entries(ENV)) process.env[key] = value;
  resetAckBus();
  resetSendPacer();
  sendWhatsAppMedia.mockReset().mockResolvedValue({ key: { id: "f1" } });
});

afterEach(() => {
  for (const key of Object.keys(ENV)) delete process.env[key];
});

async function newLink(): Promise<{ link: string; token: string; until: string }> {
  const answer = JSON.parse(await tools().create_upload_link!.execute({} as never));
  const token = uploadLinkToken(answer.upload_link) as string;
  return { link: answer.upload_link, token, until: answer.upload_until };
}

describe("create_upload_link", () => {
  it("is offered only with the media store on and a public upload address", () => {
    expect(Object.keys(tools())).toContain("create_upload_link");
    process.env.S3_ENABLED = "false";
    expect(Object.keys(tools())).not.toContain("create_upload_link");
    process.env.S3_ENABLED = "true";
    delete process.env.UPLOAD_PUBLIC_URL;
    expect(Object.keys(tools())).not.toContain("create_upload_link");
    process.env.UPLOAD_PUBLIC_URL = "ftp://wa.example.com/upload";
    expect(Object.keys(tools())).not.toContain("create_upload_link");
  });

  it("mentions the link in send_file's file_path hint only when it is offered", () => {
    const hint = (t: Record<string, Tool>) =>
      (
        t.send_file as unknown as {
          parameters: { shape: { file_path: { description?: string } } };
        }
      ).parameters.shape.file_path.description;
    expect(hint(tools())).toContain("or pass a create_upload_link link once a file is on it");
    process.env.S3_ENABLED = "false";
    expect(hint(tools())).not.toContain("create_upload_link");
  });

  it("hands out a fresh link on this line's upload address", async () => {
    const before = Date.now();
    const a = await newLink();
    const b = await newLink();
    expect(a.link).toBe(`${UPLOAD}?t=${a.token}`);
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.token).not.toBe(b.token);
    expect(Date.parse(a.until) - before).toBeGreaterThanOrEqual(30 * 60_000 - 1000);
    expect(uploadLinks.stateOf(a.token)).toEqual({ state: "open" });
  });

  it("lets send_file send what was uploaded to the link", async () => {
    const { link, token } = await newLink();
    uploadLinks.take(token);
    uploadLinks.complete(token, {
      url: "https://media.example.com/u.pdf",
      mimetype: "application/pdf",
      size: 3,
    });

    await tools().send_file!.execute({
      recipient: "551100000011@s.whatsapp.net",
      file_path: link,
      type: "document",
    } as never);

    expect(sendWhatsAppMedia).toHaveBeenCalledTimes(1);
    expect(sendWhatsAppMedia.mock.calls[0]?.[2]).toBe("https://media.example.com/u.pdf");
  });

  it("refuses to send from a link nothing was uploaded to", async () => {
    const { link } = await newLink();
    await expect(
      tools().send_file!.execute({
        recipient: "551100000011@s.whatsapp.net",
        file_path: link,
        type: "document",
      } as never),
    ).rejects.toThrow(/nothing has been uploaded to that link yet/);
    expect(sendWhatsAppMedia).not.toHaveBeenCalled();
  });
});
