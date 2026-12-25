// Rendered/raw view of an open Markdown file in the preview pane (row 2497, specs/file-editor.md): the choice is
// remembered per file in this window's browser storage, and a rebindable shortcut (toggleMarkdownView) flips it.
export type MarkdownViewMode = "preview" | "code";

const STORAGE_KEY = "orvlet.markdownViewModes.v1";
const MAX_REMEMBERED = 200;
const TOGGLE_EVENT = "orvlet:toggle-markdown-view";

function readMap(storage: Pick<Storage, "getItem"> | undefined): Record<string, MarkdownViewMode> {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(STORAGE_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(([, value]) => value === "preview" || value === "code"),
    ) as Record<string, MarkdownViewMode>;
  } catch {
    return {};
  }
}

function defaultStorage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

/** The remembered mode of a file, or undefined (the pane then starts rendered). */
export function readMarkdownViewMode(path: string | undefined, storage: Pick<Storage, "getItem"> | undefined = defaultStorage()): MarkdownViewMode | undefined {
  return path ? readMap(storage)[path] : undefined;
}

export function rememberMarkdownViewMode(
  path: string | undefined,
  mode: MarkdownViewMode,
  storage: Pick<Storage, "getItem" | "setItem"> | undefined = defaultStorage(),
): void {
  if (!path || !storage) return;
  const map = readMap(storage);
  delete map[path];
  map[path] = mode;
  const entries = Object.entries(map).slice(-MAX_REMEMBERED);
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // The choice stays for this session only.
  }
}

export function otherMarkdownViewMode(mode: MarkdownViewMode): MarkdownViewMode {
  return mode === "preview" ? "code" : "preview";
}

export function requestMarkdownViewToggle(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(TOGGLE_EVENT));
}

export function addMarkdownViewToggleListener(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(TOGGLE_EVENT, listener);
  return () => window.removeEventListener(TOGGLE_EVENT, listener);
}
