/**
 * Text matching for the search tools.
 *
 * SQLite's LOWER() folds ASCII only, so "joao" never found "João", and LIKE
 * treats `%` and `_` in the user's query as wildcards. `foldText` is registered
 * as a SQL function on the connection and applied to both sides, and
 * `containsPattern` escapes the query for `LIKE ... ESCAPE '\'`.
 */

/** Lower-case and strip accents: "João" and "JOAO" both become "joao". */
export function foldText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** A LIKE pattern that matches `query` anywhere, with its own `%`, `_` and `\` taken literally. */
export function containsPattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}
