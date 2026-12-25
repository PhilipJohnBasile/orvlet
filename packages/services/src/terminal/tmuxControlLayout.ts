// tmux control-mode layouts (row 2446). A layout string such as `bb62,159x48,0,0{79x48,0,0,0,79x48,80,0,1}`
// is parsed into panes. A pane with a zero or oversized geometry, or text that does not parse, is
// reported as degraded on its own; it never throws and never affects any other pane or window.
export interface TmuxPane {
  readonly id: number;
  readonly cols: number;
  readonly rows: number;
  readonly x: number;
  readonly y: number;
}

export interface TmuxLayoutResult {
  readonly panes: readonly TmuxPane[];
  /** Pane ids (or -1 when unreadable) that were dropped, with the reason. */
  readonly degraded: readonly { readonly id: number; readonly reason: string }[];
}

export const TMUX_MAX_PANE_CELLS = 1000;
const MAX_LAYOUT_LENGTH = 16_384;
const PANE_PATTERN = /(\d+)x(\d+),(\d+),(\d+),(\d+)(?=[,}\]]|$)/gu;

export function parseTmuxLayout(layout: string): TmuxLayoutResult {
  const panes: TmuxPane[] = [];
  const degraded: { id: number; reason: string }[] = [];
  if (typeof layout !== "string" || layout.length === 0 || layout.length > MAX_LAYOUT_LENGTH) {
    return { panes, degraded: [{ id: -1, reason: "layout is empty or too long" }] };
  }
  // Drop the checksum, then the root geometry (which has no pane id) so only leaf panes remain.
  const body = layout.replace(/^[0-9a-f]{4},/iu, "").replace(/\d+x\d+,\d+,\d+(?=[{[])/u, "");
  let matched = 0;
  const seen = new Set<number>();
  for (const match of body.matchAll(PANE_PATTERN)) {
    matched += 1;
    const [cols, rows, x, y, id] = match.slice(1).map(Number) as [number, number, number, number, number];
    if (seen.has(id)) {
      degraded.push({ id, reason: "duplicate pane id" });
      continue;
    }
    seen.add(id);
    if (cols === 0 || rows === 0) degraded.push({ id, reason: "zero-sized pane" });
    else if (cols > TMUX_MAX_PANE_CELLS || rows > TMUX_MAX_PANE_CELLS) degraded.push({ id, reason: "oversized pane" });
    else panes.push({ id, cols, rows, x, y });
  }
  if (matched === 0) degraded.push({ id: -1, reason: "no panes could be read" });
  return { panes, degraded };
}

/** Window ids to close after a layout update: always empty, since a bad pane only degrades itself. */
export function windowsToCloseAfterLayout(_result: TmuxLayoutResult): readonly number[] {
  return [];
}
