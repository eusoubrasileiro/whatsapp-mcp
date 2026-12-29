import https from "node:https";
import { fetchLatestBaileysVersion } from "@whiskeysockets/baileys";

export type WaVersion = [number, number, number];

export interface TextResponse {
  status: number;
  body: string;
}

export type GetText = (
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
) => Promise<TextResponse>;

export interface ResolveWaVersionDeps {
  env?: Record<string, string | undefined>;
  getText?: GetText;
  fallback?: () => Promise<{ version: WaVersion }>;
  timeoutMs?: number;
  warn?: (msg: string) => void;
}

export interface ResolvedWaVersion {
  version: WaVersion;
  source: "env" | "live" | "fallback";
}

const SW_URL = "https://web.whatsapp.com/sw.js";
// WhatsApp Web answers 400 unless the request looks like a page navigation. Node's global
// fetch (undici) forces `sec-fetch-mode: cors` whatever the caller sets, so the default
// getter uses node:https, which sends the headers as given.
const SW_HEADERS: Record<string, string> = {
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  accept: "text/html",
  "sec-fetch-mode": "navigate",
};

export const httpsGetText: GetText = (url, headers, timeoutMs) =>
  new Promise((resolve, reject) => {
    const req = https.get(url, { headers, timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error(`timeout after ${timeoutMs} ms`)));
    req.on("error", reject);
  });

export function parseWaVersion(text: string | undefined): WaVersion | null {
  if (!text) return null;
  const parts = text.trim().split(".");
  if (parts.length !== 3) return null;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : Number.NaN));
  if (nums.some((n) => Number.isNaN(n))) return null;
  return nums as WaVersion;
}

export function parseClientRevision(body: string): number | null {
  const m = body.match(/client_revision\\?"\s*:\s*(\d+)/);
  return m ? Number(m[1]) : null;
}

/**
 * The WhatsApp Web version to announce. WhatsApp refuses versions it has retired, and the
 * list Baileys ships (`fetchLatestBaileysVersion`) can lag behind, so the live one is read
 * from WhatsApp Web itself. `WA_VERSION` overrides both.
 */
export async function resolveWaVersion(
  deps: ResolveWaVersionDeps = {},
): Promise<ResolvedWaVersion> {
  const env = deps.env ?? process.env;
  const fromEnv = parseWaVersion(env.WA_VERSION);
  if (fromEnv) return { version: fromEnv, source: "env" };

  const getText = deps.getText ?? httpsGetText;
  try {
    const res = await getText(SW_URL, SW_HEADERS, deps.timeoutMs ?? 5000);
    if (res.status >= 200 && res.status < 300) {
      const rev = parseClientRevision(res.body);
      if (rev) return { version: [2, 3000, rev], source: "live" };
      deps.warn?.("WhatsApp Web sw.js has no client_revision; using the bundled version list");
    } else {
      deps.warn?.(`WhatsApp Web sw.js answered ${res.status}; using the bundled version list`);
    }
  } catch (err) {
    deps.warn?.(
      `WhatsApp Web version fetch failed (${String(err)}); using the bundled version list`,
    );
  }

  const fallback = deps.fallback ?? fetchLatestBaileysVersion;
  const { version } = await fallback();
  return { version: version as WaVersion, source: "fallback" };
}
