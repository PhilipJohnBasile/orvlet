/**
 * Keys inside a terminal for the workbench (specs/terminal-workbench.md): ⌘↑/⌘↓ block navigation,
 * ⌥⌘↑/⌥⌘↓ between bookmarks, ⌘I command mode, ⌘E command editor, Escape clears the selection.
 * Ctrl replaces ⌘ off Apple keyboards. Pure decision; the session applies it.
 */

export type TerminalWorkbenchKeyAction =
  | { kind: "jump"; direction: "previous" | "next"; bookmarkedOnly: boolean }
  | { kind: "commandMode" }
  | { kind: "editor" }
  | { kind: "clearSelection" };

type KeyLike = Pick<KeyboardEvent, "type" | "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

export function resolveTerminalWorkbenchKey(
  event: KeyLike,
  options: { isApple: boolean; hasBlocks: boolean; hasSelection: boolean },
): TerminalWorkbenchKeyAction | null {
  if (event.type !== "keydown") return null;
  const primary = options.isApple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (event.key === "Escape" && !primary && !event.altKey && !event.shiftKey && options.hasSelection) {
    return { kind: "clearSelection" };
  }
  if (!primary || event.shiftKey) return null;
  if ((event.key === "ArrowUp" || event.key === "ArrowDown") && options.hasBlocks) {
    return { kind: "jump", direction: event.key === "ArrowUp" ? "previous" : "next", bookmarkedOnly: event.altKey };
  }
  if (event.altKey) return null;
  const key = event.key.toLowerCase();
  if (key === "i") return { kind: "commandMode" };
  if (key === "e") return { kind: "editor" };
  return null;
}
