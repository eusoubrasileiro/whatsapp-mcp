import type { Logger } from "pino";
import { readInstanceIdentity } from "./instance-identity.ts";

export type NtfyConfig = {
  topicUrl: string;
  token?: string;
  /** Put in front of every push title, e.g. `[empresa] ` — which WhatsApp line is calling. */
  titlePrefix?: string;
};

export type NtfyMessage = {
  title: string;
  message: string;
  priority?: 1 | 2 | 3 | 4 | 5;
  tags?: string[];
  click?: string;
};

export type SendNtfy = (msg: NtfyMessage) => Promise<void>;

/** A push that ntfy has not taken by then is dropped (and logged). */
const NTFY_TIMEOUT_MS = 10_000;

/**
 * An HTTP header value that keeps accents and emoji. Header bytes are Latin-1, and ntfy reads
 * them as UTF-8, so a raw "Conexão" arrived garbled and an em-dash or emoji was dropped. Plain
 * ASCII goes as is; anything else goes as an RFC 2047 encoded-word, which ntfy decodes.
 */
function headerValue(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  return `=?UTF-8?B?${Buffer.from(text, "utf8").toString("base64")}?=`;
}

/** `decodeURI`, or the text itself when it holds a stray `%`. */
function decodeURISafe(text: string): string {
  try {
    return decodeURI(text);
  } catch {
    return text;
  }
}

/**
 * ntfy settings from the environment, or `null` (pushes become no-ops) when no topic is set.
 * With an instance identity, every title gets `[<label>] ` in front — here, in the config, so
 * no call site has to remember it.
 */
export function resolveNtfyConfig(
  env: Record<string, string | undefined> = process.env,
): NtfyConfig | null {
  if (!env.NTFY_TOPIC_URL) return null;
  const identity = readInstanceIdentity(env);
  return {
    topicUrl: env.NTFY_TOPIC_URL,
    token: env.NTFY_TOKEN,
    ...(identity ? { titlePrefix: `[${identity.label}] ` } : {}),
  };
}

export function createNtfy(logger: Logger, config: NtfyConfig | null): SendNtfy {
  if (!config) {
    return async () => {};
  }

  const { topicUrl, token, titlePrefix = "" } = config;
  // On ntfy.sh the topic name is the secret: whoever knows it reads every push. Logs get the host.
  const host = hostOf(topicUrl);

  return async (msg) => {
    const title = `${titlePrefix}${msg.title}`;
    const headers: Record<string, string> = { Title: headerValue(title) };
    if (msg.priority !== undefined) headers.Priority = String(msg.priority);
    if (msg.tags && msg.tags.length > 0) headers.Tags = headerValue(msg.tags.join(","));
    if (msg.click) headers.Click = encodeURI(decodeURISafe(msg.click));
    if (token) headers.Authorization = `Bearer ${token}`;

    try {
      const res = await fetch(topicUrl, {
        method: "POST",
        headers,
        body: msg.message,
        // A push is a side note: never let a slow or silent ntfy hold up whoever sent it.
        signal: AbortSignal.timeout(NTFY_TIMEOUT_MS),
      });
      if (!res.ok) {
        logger.warn({ status: res.status, host }, "ntfy returned non-2xx status");
        return;
      }
      logger.info({ title }, "ntfy push sent");
    } catch (err) {
      logger.warn({ err, host }, "ntfy fetch failed");
    }
  };
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "(invalid NTFY_TOPIC_URL)";
  }
}
