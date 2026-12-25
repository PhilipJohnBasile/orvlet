/**
 * Predicted next commands from this window's own command history (specs/terminal-workbench.md,
 * "Next commands and command mode"). Local and deterministic; no model. Pure.
 */

export interface CommandHistoryEntry {
  command: string;
  /** Milliseconds since the epoch when the command finished (or started). */
  at: number;
}

function normalize(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

/** The program and its first word that is not a flag, e.g. `git commit` for `git commit -m x`. */
export function commandFamily(command: string): string {
  const words = normalize(command).split(" ").filter((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
  const program = words[0] ?? "";
  const sub = words.slice(1).find((word) => !word.startsWith("-"));
  return sub ? `${program} ${sub}` : program;
}

/**
 * Up to `limit` commands likely to follow `lastCommand`: first the commands that followed it (or,
 * failing that, its family) before, by count then recency; then recent commands of the same
 * program. `history` is in chronological order.
 */
export function predictNextCommands(
  history: readonly CommandHistoryEntry[],
  lastCommand: string,
  limit = 3,
): string[] {
  const last = normalize(lastCommand);
  if (!last || limit <= 0) return [];
  const entries = history.map((entry) => ({ command: normalize(entry.command), at: entry.at })).filter((entry) => entry.command);
  const scoreSuccessors = (matches: (command: string) => boolean) => {
    const scores = new Map<string, { count: number; at: number }>();
    for (let index = 0; index + 1 < entries.length; index += 1) {
      const current = entries[index]!;
      const next = entries[index + 1]!;
      if (!matches(current.command) || next.command === current.command) continue;
      const score = scores.get(next.command) ?? { count: 0, at: 0 };
      scores.set(next.command, { count: score.count + 1, at: Math.max(score.at, next.at) });
    }
    return [...scores.entries()]
      .sort((a, b) => b[1].count - a[1].count || b[1].at - a[1].at)
      .map(([command]) => command);
  };
  const result: string[] = [];
  const add = (command: string) => {
    if (result.length < limit && command !== last && !result.includes(command)) result.push(command);
  };
  scoreSuccessors((command) => command === last).forEach(add);
  const family = commandFamily(last);
  if (result.length < limit) scoreSuccessors((command) => commandFamily(command) === family).forEach(add);
  if (result.length < limit) {
    const program = family.split(" ")[0];
    for (let index = entries.length - 1; index >= 0 && result.length < limit; index -= 1) {
      const command = entries[index]!.command;
      if (command.split(" ")[0] === program) add(command);
    }
  }
  return result;
}

/** Distinct commands, newest first, for completion. */
export function recentDistinctCommands(history: readonly CommandHistoryEntry[], limit = 200): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (let index = history.length - 1; index >= 0 && result.length < limit; index -= 1) {
    const command = normalize(history[index]!.command);
    if (!command || seen.has(command)) continue;
    seen.add(command);
    result.push(command);
  }
  return result;
}
