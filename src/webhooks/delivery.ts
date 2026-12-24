/**
 * Webhook delivery: sign + POST one event to one subscriber, and fan an inbound
 * message out to all matching subscribers. Modeled on the ntfy isolation
 * (src/ntfy.ts): a slow/down/erroring target NEVER throws and NEVER affects the
 * WhatsApp connection. The subscription secret never appears in any log object.
 */

import { createHmac } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { Logger } from "pino";

import { OutboundError, outboundRequest } from "../outbound-http.ts";
import { buildInboundEvent } from "./event.ts";
import { matchSubscriptions } from "./registry.ts";
import { wasSentByUs } from "./sent-tracker.ts";
import { deliveryPolicy } from "./target-policy.ts";
import type { InboundMessageInput, Subscription } from "./types.ts";

/** A subscriber that has not answered by then is a failed delivery. */
const DELIVERY_TIMEOUT_MS = 10_000;

/**
 * Waits before each retry of a failed delivery: three attempts in all, over about 35 s.
 * Kept in memory only, so a restart in that window loses the retry.
 */
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [5_000, 30_000];

/** A timeout, a dropped connection, 408, 429 or a 5xx may pass on a second try; a 4xx won't. */
function isRetryable(failure: unknown): boolean {
  if (failure instanceof OutboundError)
    return failure.kind === "timeout" || failure.kind === "network";
  if (typeof failure === "object" && failure !== null && "status" in failure) {
    const status = (failure as { status: number }).status;
    return status === 408 || status === 429 || status >= 500;
  }
  return false;
}

/** HMAC-SHA256 hex of `payload` keyed by `secret`. */
export function signPayload(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

export function isAudioMessage(msg: Pick<InboundMessageInput, "media_type" | "mimetype">): boolean {
  if (msg.media_type === "audio" || msg.media_type === "ptt") return true;
  return Boolean(msg.mimetype?.startsWith("audio/"));
}

/**
 * True when `chatJid` is the connected account's own self-chat (you ↔ you).
 * Compares the bare user part, ignoring @domain and :device suffixes, so
 * `5531…@s.whatsapp.net` matches a connected user reported as `5531…`.
 */
export function isSelfChatJid(chatJid: string, ownUser: string | null | undefined): boolean {
  if (!ownUser) return false;
  const user = (s: string) => s.split("@")[0].split(":")[0];
  return user(chatJid) === user(ownUser);
}

/**
 * Deliver one event to one subscriber. Never throws. The POST goes through `outbound-http.ts`:
 * public addresses only unless the operator listed the host (`target-policy.ts`), no redirect
 * followed, the reply drained unread, 10 s at most per attempt. A timeout, a dropped connection,
 * 408, 429 or a 5xx is retried after each of `retryDelaysMs` (default 5 s, then 30 s).
 *
 * Auth (when a secret is set):
 *  - `hmac` (default): `X-Webhook-Signature: sha256=<hmac(timestamp.body)>` plus
 *    `X-Webhook-Timestamp`. The secret is given once at registration and is never
 *    re-transmitted — the subscriber recomputes and compares.
 *  - `bearer`: `Authorization: Bearer <secret>` — for consumers that can't verify HMAC.
 */
export async function deliverEvent(
  sub: Subscription,
  msg: InboundMessageInput,
  transcript: string | null,
  logger: Logger,
  retryDelaysMs: readonly number[] = DEFAULT_RETRY_DELAYS_MS,
): Promise<void> {
  let body: string;
  try {
    body = JSON.stringify(buildInboundEvent(sub, msg, transcript));
  } catch (err) {
    logger.warn({ err, subId: sub.id }, "webhook delivery failed");
    return;
  }

  const attempts = retryDelaysMs.length + 1;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let failure: unknown;
    try {
      const res = await outboundRequest(sub.targetUrl, {
        method: "POST",
        headers: deliveryHeaders(sub, body, attempt),
        body,
        timeoutMs: DELIVERY_TIMEOUT_MS,
        maxBytes: 0,
        maxRedirects: 0,
        readBody: false,
        ...deliveryPolicy(sub.targetUrl),
      });
      if (res.status >= 200 && res.status < 300) {
        logger.debug({ subId: sub.id, message_id: msg.id, attempt }, "webhook delivered");
        return;
      }
      failure = { status: res.status };
    } catch (err) {
      failure = err;
    }

    const retry = attempt < attempts && isRetryable(failure);
    const fields =
      failure instanceof Error
        ? { err: failure, subId: sub.id, attempt }
        : { status: (failure as { status: number }).status, subId: sub.id, attempt };
    logger.warn(
      { ...fields, willRetry: retry },
      failure instanceof Error ? "webhook delivery failed" : "webhook delivery returned non-2xx",
    );
    if (!retry) return;
    await sleep(retryDelaysMs[attempt - 1]);
  }
}

/**
 * Headers for one attempt. The HMAC timestamp is taken per attempt so a retry still passes
 * the subscriber's freshness check. `X-Webhook-Attempt` counts from 1; the body (and its
 * `message_id`) is the same on every attempt, so a subscriber can drop a repeat.
 */
function deliveryHeaders(sub: Subscription, body: string, attempt: number): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Webhook-Attempt": String(attempt),
  };
  if (sub.secret) {
    if (sub.authMode === "bearer") {
      headers.Authorization = `Bearer ${sub.secret}`;
    } else {
      const timestamp = String(Math.floor(Date.now() / 1000));
      headers["X-Webhook-Timestamp"] = timestamp;
      headers["X-Webhook-Signature"] = `sha256=${signPayload(`${timestamp}.${body}`, sub.secret)}`;
    }
  }
  return headers;
}

export interface DispatchDeps<T extends InboundMessageInput = InboundMessageInput> {
  logger: Logger;
  /**
   * Returns a transcript for an audio message, or null. Injected to avoid a
   * webhooks→whatsapp import cycle. Receives the full message type passed to
   * dispatchInbound (e.g. ParsedMessage), so it can reach media-fetch fields.
   */
  transcribe?: (msg: T) => Promise<string | null>;
  /**
   * The connected account's own JIDs (phone-number and LID, device suffix
   * stripped). Used to (a) detect the self-chat — a self-chat is all is_from_me,
   * so your messages there are always forwarded, zero config — and (b) let a
   * self-chat (which WhatsApp keys under your LID) also match a subscription that
   * allow-listed your number. The agent's own replies are still suppressed (loop guard).
   */
  ownJids?: string[];
}

/**
 * Fan an inbound message out to every matching subscription. Transcribes at most
 * once per message (only when some matching subscription wants it). Never throws.
 */
export async function dispatchInbound<T extends InboundMessageInput>(
  msg: T,
  deps: DispatchDeps<T>,
): Promise<void> {
  try {
    // Loop guard: a message this MCP sent (e.g. an agent reply) echoes back via
    // messages.upsert as is_from_me — never forward it, or the agent talks to
    // itself forever. Applies to every subscription regardless of its settings.
    if (wasSentByUs(msg.id)) return;

    const ownJids = deps.ownJids ?? [];
    const isSelfChat = ownJids.some((j) => isSelfChatJid(msg.chat_jid, j));

    // A self-chat is keyed under your LID, but you'd naturally allow-list your
    // number — so also match subscriptions targeting any of your own JIDs.
    const matched = matchSubscriptions(msg.chat_jid);
    if (isSelfChat) {
      const seen = new Set(matched.map((s) => s.id));
      for (const j of ownJids) {
        for (const s of matchSubscriptions(j)) {
          if (!seen.has(s.id)) {
            seen.add(s.id);
            matched.push(s);
          }
        }
      }
    }

    // Direction filter: a genuine inbound (is_from_me=false) always qualifies. An
    // is_from_me message (you typing) qualifies when it's your self-chat (auto) OR
    // the subscription opted in via include_from_me (for a shared group/contact).
    const subs = matched.filter((s) => (msg.is_from_me ? isSelfChat || s.includeFromMe : true));
    if (subs.length === 0) return;

    let transcript: string | null = null;
    if (deps.transcribe && isAudioMessage(msg) && subs.some((s) => s.transcribe)) {
      try {
        transcript = await deps.transcribe(msg);
      } catch (err) {
        deps.logger.warn({ err, message_id: msg.id }, "inbound transcription failed");
      }
    }

    await Promise.all(
      subs.map((sub) => deliverEvent(sub, msg, sub.transcribe ? transcript : null, deps.logger)),
    );
  } catch (err) {
    deps.logger.warn({ err, chatId: msg.chat_jid }, "inbound webhook dispatch failed");
  }
}
