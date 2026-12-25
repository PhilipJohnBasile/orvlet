// Pure model of the background sessions manager (specs/background-sessions-manager.md, row 2769):
// filtering by name or task text and resolving a partial name to exactly one session. The desktop
// pane and `orvlet sessions` both use it; it reads no state and starts nothing.

export type BackgroundSessionState = "starting" | "running" | "idle" | "finished" | "failed" | "stopped";

export interface BackgroundSessionLike {
  id: string;
  name: string;
  /** The task text the session was started with (or its command). */
  task?: string;
  state: BackgroundSessionState;
}

export function backgroundSessionIsLive(state: BackgroundSessionState): boolean {
  return state === "starting" || state === "running" || state === "idle";
}

/** Case-insensitive; every whitespace-separated word of the query must occur in the name, id or task. */
export function filterBackgroundSessions<T extends BackgroundSessionLike>(items: readonly T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...items];
  return items.filter((item) => {
    const haystack = `${item.name}\n${item.id}\n${item.task ?? ""}`.toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

export type BackgroundSessionResolution<T extends BackgroundSessionLike> =
  | { ok: true; session: T }
  | { ok: false; reason: "empty" | "none" | "ambiguous"; matches: T[] };

/**
 * Exact id or name wins; otherwise a name or id prefix must match exactly one session, then a name
 * substring. More than one candidate at the first level that matches anything is refused (never guessed).
 */
export function resolveBackgroundSession<T extends BackgroundSessionLike>(
  items: readonly T[],
  partial: string,
): BackgroundSessionResolution<T> {
  const needle = partial.trim().toLowerCase();
  if (!needle) return { ok: false, reason: "empty", matches: [] };
  const levels: Array<(item: T) => boolean> = [
    (item) => item.id.toLowerCase() === needle || item.name.toLowerCase() === needle,
    (item) => item.id.toLowerCase().startsWith(needle) || item.name.toLowerCase().startsWith(needle),
    (item) => item.name.toLowerCase().includes(needle),
  ];
  for (const level of levels) {
    const matches = items.filter(level);
    if (matches.length === 1) return { ok: true, session: matches[0]! };
    if (matches.length > 1) return { ok: false, reason: "ambiguous", matches };
  }
  return { ok: false, reason: "none", matches: [] };
}
