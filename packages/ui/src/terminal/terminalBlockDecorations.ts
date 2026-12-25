/**
 * Block decorations in the terminal (specs/terminal-workbench.md, "Command blocks"): a thin line
 * above each finished block colored by status, a bookmark mark, and a highlight of the selected
 * block. Decorations are recreated when the terminal's width changes.
 */
import type { IDecoration, IDisposable, Terminal as XTerm } from "@xterm/xterm";
import type { TerminalBlockTracker, TrackedBlock } from "@/terminal/terminalBlockTracker.js";

const STATUS_COLOR: Record<string, string> = {
  success: "var(--color-success)",
  failed: "var(--color-destructive)",
  interrupted: "var(--color-warning)",
};

function decorationKey(block: TrackedBlock, cols: number): string {
  return `${block.status}|${block.bookmarkId ? "b" : ""}|${cols}`;
}

export function decorateTerminalBlocks(term: XTerm, tracker: TerminalBlockTracker): IDisposable {
  const separators = new Map<string, { key: string; decoration: IDecoration }>();
  let selection: { id: string; decoration: IDecoration } | null = null;

  const renderSeparator = (block: TrackedBlock) => {
    const key = decorationKey(block, term.cols);
    const existing = separators.get(block.id);
    if (existing?.key === key) return;
    existing?.decoration.dispose();
    separators.delete(block.id);
    if (block.status === "running" || block.promptMarker.isDisposed) return;
    const decoration = term.registerDecoration({ marker: block.promptMarker, width: term.cols, height: 1, layer: "top" });
    if (!decoration) return;
    decoration.onRender((element) => {
      element.style.pointerEvents = "none";
      element.style.boxSizing = "border-box";
      element.style.borderTop = `1px solid ${STATUS_COLOR[block.status] ?? "var(--color-border)"}`;
      element.style.opacity = "0.7";
      element.textContent = "";
      if (block.bookmarkId) {
        const mark = element.ownerDocument.createElement("span");
        mark.textContent = "★";
        mark.setAttribute("aria-label", "Bookmarked");
        mark.style.cssText = "position:absolute;right:2px;top:0;font-size:10px;line-height:1;color:var(--color-warning)";
        element.appendChild(mark);
      }
    });
    separators.set(block.id, { key, decoration });
  };

  const renderSelection = () => {
    const selectedId = tracker.selectedBlockId;
    if (selection && selection.id === selectedId) return;
    selection?.decoration.dispose();
    selection = null;
    const block = selectedId ? tracker.getBlock(selectedId) : undefined;
    if (!block || block.promptMarker.isDisposed) return;
    const endLine = block.endMarker && !block.endMarker.isDisposed ? block.endMarker.line : block.promptMarker.line;
    const height = Math.max(1, Math.min(endLine - block.promptMarker.line + 1, 1000));
    const decoration = term.registerDecoration({ marker: block.promptMarker, width: term.cols, height, layer: "bottom" });
    if (!decoration) return;
    decoration.onRender((element) => {
      element.style.pointerEvents = "none";
      element.style.background = "color-mix(in srgb, var(--color-primary) 12%, transparent)";
    });
    selection = { id: block.id, decoration };
  };

  const sync = () => {
    const live = new Set<string>();
    for (const block of tracker.blocks()) {
      live.add(block.id);
      renderSeparator(block);
    }
    for (const [id, entry] of separators) {
      if (!live.has(id)) {
        entry.decoration.dispose();
        separators.delete(id);
      }
    }
    renderSelection();
  };

  const changes = tracker.onDidChange(sync);
  const resize = term.onResize(() => {
    selection?.decoration.dispose();
    selection = null;
    sync();
  });
  sync();
  return {
    dispose: () => {
      changes.dispose();
      resize.dispose();
      for (const entry of separators.values()) entry.decoration.dispose();
      separators.clear();
      selection?.decoration.dispose();
    },
  };
}
