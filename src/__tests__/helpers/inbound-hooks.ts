import { startConnection } from "@amiticia/baileys-client";
import { vi } from "vitest";
import { connectionState, socketState, startWhatsAppConnection } from "../../whatsapp.ts";

/**
 * Start the adapter against a fake connection and return the hooks it registered, so a test can
 * deliver WhatsApp events and read the result back from the database.
 *
 * The test file must mock `startConnection` of `@amiticia/baileys-client` itself.
 */
export async function captureInboundHooks(logger: any, socket: any = {}) {
  connectionState.status = "disconnected";
  socketState.socket = null;
  vi.mocked(startConnection).mockReset();
  vi.mocked(startConnection).mockResolvedValue({
    socket,
    socketState: { socket },
    connectionState: { ...connectionState },
  } as never);
  await startWhatsAppConnection(logger);
  return vi.mocked(startConnection).mock.calls[0][0].hooks!;
}
