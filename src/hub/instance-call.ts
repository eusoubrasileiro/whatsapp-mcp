/**
 * One call to one instance's hub-only routes. The secret goes only to the configured address:
 * a redirect is an error, the call has a time limit and an answer has a size limit.
 */
import type { HubInstance } from "./config.ts";

/** The longest answer read; anything longer is treated as no answer. */
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;

export interface InstanceCall {
  secret: string;
  instances: HubInstance[];
  label: string;
  path: string;
  timeoutMs: number;
  /** Posted as JSON; without it the call is a GET. */
  body?: Record<string, unknown>;
}

export type InstanceAnswer =
  /** `data` is `null` when the body was too long or not JSON. */
  { status: number; data: unknown } | { status: null; timedOut: boolean };

async function readJson(res: Response): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > MAX_ANSWER_BYTES) return null;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

export async function callInstance(call: InstanceCall): Promise<InstanceAnswer> {
  const instance = call.instances.find((candidate) => candidate.label === call.label);
  if (!instance) return { status: null, timedOut: false };
  const { body } = call;
  try {
    const res = await fetch(`${instance.baseUrl}${call.path}`, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${call.secret}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      // A redirect would carry the secret somewhere the operator never configured.
      redirect: "error",
      signal: AbortSignal.timeout(call.timeoutMs),
    });
    return { status: res.status, data: await readJson(res) };
  } catch (err) {
    return { status: null, timedOut: (err as Error).name === "TimeoutError" };
  }
}
