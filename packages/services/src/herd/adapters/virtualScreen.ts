// The screen a terminal program drew (specs/herd.md, "Status"): the recent raw output replayed into a
// headless terminal of the pane's size, so in-place redraws (cursor moves, erased lines, cleared
// screens) are applied the way the user sees them. Detection reads this screen, not the raw stream.
import headless from "@xterm/headless";

const { Terminal } = headless as unknown as typeof import("@xterm/headless");

/** The visible screen rows, top to bottom, with trailing blanks removed from each row. */
export async function renderVisibleScreen(raw: string, cols: number, rows: number): Promise<string[]> {
  const terminal = new Terminal({
    cols: Math.max(20, Math.min(500, Math.floor(cols) || 80)),
    rows: Math.max(5, Math.min(200, Math.floor(rows) || 24)),
    scrollback: 0,
    allowProposedApi: true,
  });
  try {
    await new Promise<void>((resolve) => terminal.write(raw, resolve));
    const buffer = terminal.buffer.active;
    const lines: string[] = [];
    for (let row = 0; row < terminal.rows; row += 1) {
      lines.push(buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "");
    }
    return lines;
  } finally {
    terminal.dispose();
  }
}
