/**
 * Ceilings on how many rows one tool call may ask for. Without them `limit: 1000000` reads
 * the whole history into memory in the process that holds the WhatsApp connection, and
 * floods the agent's context. 200 matches `get_new_messages`; page through for more.
 */
export const MAX_LIMIT = 200;

/** Ceiling on `before` / `after` in `get_message_context`. */
export const MAX_CONTEXT = 50;
