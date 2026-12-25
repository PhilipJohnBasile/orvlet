// Conversation turn navigator model (row 2512, specs/turn-navigator.md): one entry per user turn with a short label,
// the turn's index and a count of tool calls, so a long conversation can be jumped through.
export interface NavigatorTurnInput {
  id: string;
  userText: string;
  toolCallCount: number;
}
export interface NavigatorEntry {
  id: string;
  ordinal: number;
  label: string;
  toolCallCount: number;
}
const MAX_LABEL = 72;

export function buildTurnNavigator(turns: readonly NavigatorTurnInput[], filter = ""): NavigatorEntry[] {
  const needle = filter.trim().toLowerCase();
  const entries: NavigatorEntry[] = [];
  turns.forEach((turn, index) => {
    const collapsed = turn.userText.replace(/\s+/gu, " ").trim();
    if (needle && !collapsed.toLowerCase().includes(needle)) return;
    const label = collapsed.length > MAX_LABEL ? `${collapsed.slice(0, MAX_LABEL - 1)}…` : collapsed || "(no text)";
    entries.push({ id: turn.id, ordinal: index + 1, label, toolCallCount: turn.toolCallCount });
  });
  return entries;
}

/** The turn to jump to when stepping from `currentId` by `delta` among the (filtered) entries; clamps at the ends. */
export function stepTurn(entries: readonly NavigatorEntry[], currentId: string | undefined, delta: 1 | -1): string | undefined {
  if (entries.length === 0) return undefined;
  const at = entries.findIndex((entry) => entry.id === currentId);
  const next = at < 0 ? (delta === 1 ? 0 : entries.length - 1) : Math.min(entries.length - 1, Math.max(0, at + delta));
  return entries[next]!.id;
}
