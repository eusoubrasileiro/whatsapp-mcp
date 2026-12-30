/**
 * Harness: one page in a real headless Chrome, driven over the DevTools protocol (no browser
 * library). Chrome resolves no name but loopback, so the page cannot reach anything else.
 *
 * Needs Chrome or Chromium on the machine; `CHROME_BIN` names one that is elsewhere.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

const CANDIDATES = ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
const START_TIMEOUT_MS = 30_000;
const WAIT_TIMEOUT_MS = 10_000;

const KEYS = {
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  ShiftTab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 8 },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
};

export interface E2ePage {
  goto(url: string): Promise<void>;
  reload(): Promise<void>;
  /** The value of a JavaScript expression in the page. */
  evaluate<T>(expression: string): Promise<T>;
  /** Resolves once the expression is true; throws after 10 seconds. */
  until(expression: string): Promise<void>;
  /** A real key press on whatever has the focus. */
  press(key: keyof typeof KEYS): Promise<void>;
  /** Text typed into whatever has the focus. */
  type(text: string): Promise<void>;
  close(): Promise<void>;
}

function chromePath(): string {
  const found = [process.env.CHROME_BIN, ...CANDIDATES].find((p) => p && fs.existsSync(p));
  if (!found) throw new Error("this spec needs Chrome or Chromium; set CHROME_BIN to one");
  return found;
}

export async function openPage(viewport: { width: number; height: number }): Promise<E2ePage> {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "whatsapp-hub-e2e-chrome-"));
  const chrome = spawn(
    chromePath(),
    [
      "--headless=new",
      "--no-sandbox", // it only ever loads the hub under test, on loopback
      "--no-first-run",
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const exited = new Promise<void>((resolve) => chrome.once("exit", () => resolve()));

  const endpoint = await new Promise<string>((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => {
      chrome.kill("SIGKILL");
      reject(new Error(`Chrome did not start:\n${stderr}`));
    }, START_TIMEOUT_MS);
    chrome.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      const url = /DevTools listening on (ws:\/\/\S+)/.exec(stderr)?.[1];
      if (!url) return;
      clearTimeout(timer);
      resolve(url);
    });
  });

  const socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => socket.once("open", resolve).once("error", reject));
  const waiting = new Map<number, (message: Record<string, any>) => void>();
  socket.on("message", (data) => {
    const message = JSON.parse(data.toString());
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  let lastId = 0;
  const send = (method: string, params: object = {}, sessionId?: string) =>
    new Promise<any>((resolve, reject) => {
      const id = ++lastId;
      waiting.set(id, ({ result, error }) =>
        error ? reject(new Error(`${method}: ${error.message}`)) : resolve(result),
      );
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });

  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const inPage = (method: string, params: object = {}) => send(method, params, sessionId);
  await inPage("Emulation.setDeviceMetricsOverride", {
    ...viewport,
    deviceScaleFactor: 1,
    mobile: true,
  });

  const evaluate = async <T>(expression: string): Promise<T> => {
    const { result, exceptionDetails } = await inPage("Runtime.evaluate", {
      expression,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(`${expression}: ${exceptionDetails.text}`);
    return result.value as T;
  };

  const until = async (expression: string): Promise<void> => {
    const deadline = Date.now() + WAIT_TIMEOUT_MS;
    for (;;) {
      // A navigation in progress has no page to ask: that is "not yet".
      if (await evaluate<boolean>(expression).catch(() => false)) return;
      if (Date.now() > deadline) throw new Error(`never became true: ${expression}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  /** Waits for a new document, told apart from the old one by a mark the old one carries. */
  const navigate = async (go: () => Promise<unknown>): Promise<void> => {
    await evaluate("window.oldDocument = true");
    await go();
    await until("!window.oldDocument && document.readyState === 'complete'");
  };

  return {
    goto: (url) => navigate(() => inPage("Page.navigate", { url })),
    reload: () => navigate(() => inPage("Page.reload")),
    evaluate,
    until,
    async press(key) {
      await inPage("Input.dispatchKeyEvent", { type: "keyDown", ...KEYS[key] });
      await inPage("Input.dispatchKeyEvent", { type: "keyUp", ...KEYS[key] });
    },
    async type(text) {
      await inPage("Input.insertText", { text });
    },
    async close() {
      socket.close();
      chrome.kill("SIGKILL");
      await exited;
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
