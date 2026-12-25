// Editing files in the Files pane (specs/file-editor.md): pure helpers (line endings, indentation,
// find) and the renderer's draft store. Drafts live in memory per window, keyed by workspace key and
// absolute path, so switching or reopening a tab keeps unsaved text; only Save writes anything.
import { create } from "zustand";
import { COMPLETION_CONTEXT_FILES, isSecretFilePath, type WorkspaceTextFileVersion } from "@orvlet/shared";

export type LineEnding = "lf" | "crlf";

/** The file's line ending, from its first line break (LF when there is none). */
export function detectLineEnding(content: string): LineEnding {
  const index = content.indexOf("\n");
  return index > 0 && content[index - 1] === "\r" ? "crlf" : "lf";
}

/** Text as the text area holds it: LF only. */
export function toEditorText(content: string): string {
  return content.replace(/\r\n?/gu, "\n");
}

/** Text as it is saved: the file's own line ending. */
export function applyLineEnding(text: string, lineEnding: LineEnding): string {
  const normalized = toEditorText(text);
  return lineEnding === "crlf" ? normalized.replace(/\n/gu, "\r\n") : normalized;
}

/** One indentation level for the file: a tab when lines are indented with tabs, else two spaces. */
export function detectIndentUnit(text: string): string {
  let tabs = 0;
  let spaces = 0;
  for (const line of text.split("\n", 2_000)) {
    if (line.startsWith("\t")) tabs += 1;
    else if (line.startsWith("  ")) spaces += 1;
  }
  return tabs > spaces ? "\t" : "  ";
}

export interface TextEdit {
  /** Replace [start, end) with `text`, then select [selectionStart, selectionEnd). */
  start: number;
  end: number;
  text: string;
  selectionStart: number;
  selectionEnd: number;
}

function lineStartAt(text: string, index: number): number {
  return text.lastIndexOf("\n", Math.max(0, index - 1)) + 1;
}

/** Tab: insert one level at the caret, or indent every selected line. */
export function indentEdit(text: string, selectionStart: number, selectionEnd: number, unit: string): TextEdit {
  if (selectionStart === selectionEnd || !text.slice(selectionStart, selectionEnd).includes("\n")) {
    return {
      start: selectionStart,
      end: selectionEnd,
      text: unit,
      selectionStart: selectionStart + unit.length,
      selectionEnd: selectionStart + unit.length,
    };
  }
  const start = lineStartAt(text, selectionStart);
  const block = text.slice(start, selectionEnd);
  const lines = block.split("\n");
  const indented = lines.map((line, index) => (index === lines.length - 1 && line === "" ? line : unit + line)).join("\n");
  return {
    start,
    end: selectionEnd,
    text: indented,
    selectionStart: selectionStart + unit.length,
    selectionEnd: start + indented.length,
  };
}

/** Shift+Tab: remove one level from every line the selection touches. */
export function outdentEdit(text: string, selectionStart: number, selectionEnd: number, unit: string): TextEdit | null {
  const start = lineStartAt(text, selectionStart);
  const endOfLine = text.indexOf("\n", selectionEnd === selectionStart ? selectionEnd : Math.max(selectionStart, selectionEnd - 1));
  const end = endOfLine === -1 ? text.length : endOfLine;
  const lines = text.slice(start, end).split("\n");
  let removedFirst = 0;
  let removedTotal = 0;
  const outdented = lines.map((line, index) => {
    const remove = line.startsWith(unit) ? unit.length : line.startsWith("\t") ? 1 : line.match(/^ {1,2}/u)?.[0].length ?? 0;
    if (index === 0) removedFirst = remove;
    removedTotal += remove;
    return line.slice(remove);
  });
  if (removedTotal === 0) return null;
  const replaced = outdented.join("\n");
  return {
    start,
    end,
    text: replaced,
    selectionStart: Math.max(start, selectionStart - removedFirst),
    selectionEnd: Math.max(start, selectionEnd - removedTotal),
  };
}

export interface FindMatch {
  start: number;
  end: number;
}

export const FIND_MAX_MATCHES = 5_000;

/** Plain-text matches (not regular expressions), at most FIND_MAX_MATCHES. */
export function findMatches(text: string, query: string, matchCase: boolean): FindMatch[] {
  if (!query) return [];
  const haystack = matchCase ? text : text.toLowerCase();
  const needle = matchCase ? query : query.toLowerCase();
  const matches: FindMatch[] = [];
  let index = haystack.indexOf(needle);
  while (index !== -1 && matches.length < FIND_MAX_MATCHES) {
    matches.push({ start: index, end: index + needle.length });
    index = haystack.indexOf(needle, index + Math.max(1, needle.length));
  }
  return matches;
}

/** The match at or after `position`, wrapping around; -1 when there is none. */
export function nextMatchIndex(matches: readonly FindMatch[], position: number, backwards: boolean): number {
  if (matches.length === 0) return -1;
  if (backwards) {
    for (let index = matches.length - 1; index >= 0; index -= 1) {
      if (matches[index]!.start < position) return index;
    }
    return matches.length - 1;
  }
  const found = matches.findIndex((match) => match.start >= position);
  return found === -1 ? 0 : found;
}

export function lineOfOffset(text: string, offset: number): number {
  let line = 0;
  let index = text.indexOf("\n");
  while (index !== -1 && index < offset) {
    line += 1;
    index = text.indexOf("\n", index + 1);
  }
  return line;
}

export function getFileEditorDraftKey(params: {
  workspacePath: string;
  workspaceIdentity?: string | null;
  path: string;
}): string {
  return `${params.workspaceIdentity?.trim() || params.workspacePath}\u0000${params.path}`;
}

export interface FileEditorDraft {
  /** The text on disk the draft is based on, in editor form (LF). */
  baseText: string;
  version: WorkspaceTextFileVersion;
  /** The line ending on disk the draft is based on (optional on legacy fixtures). */
  baseLineEnding?: LineEnding;
  lineEnding: LineEnding;
  text: string;
}

export function isDraftDirty(draft: FileEditorDraft | undefined): boolean {
  if (!draft) return false;
  if (draft.text !== draft.baseText) return true;
  return draft.baseLineEnding !== undefined && draft.lineEnding !== draft.baseLineEnding;
}

interface FileEditorDraftState {
  recentEditorKeys: readonly string[];
  viewed(key: string): void;
  drafts: Record<string, FileEditorDraft>;
  /** Loads the disk version; keeps an existing dirty draft unless `replace` is set. */
  load(key: string, content: string, version: WorkspaceTextFileVersion, replace: boolean): FileEditorDraft;
  setText(key: string, text: string): void;
  setLineEnding(key: string, lineEnding: LineEnding): void;
  /** Restores both text and line ending to the version on disk. */
  revert(key: string): void;
  /** After a save: the saved text (and line ending) becomes the base. */
  markSaved(key: string, savedText: string, version: WorkspaceTextFileVersion, savedLineEnding?: LineEnding): void;
  discard(key: string): void;
}

export const useFileEditorDraftStore = create<FileEditorDraftState>()((set, get) => ({
  drafts: {},
  recentEditorKeys: [],
  viewed(key) {
    const recent = get().recentEditorKeys;
    if (recent[0] !== key) set({ recentEditorKeys: [key, ...recent.filter((other) => other !== key)].slice(0, 16) });
  },
  load(key, content, version, replace) {
    const existing = get().drafts[key];
    if (existing && !replace && isDraftDirty(existing)) return existing;
    const baseText = toEditorText(content);
    const lineEnding = detectLineEnding(content);
    const draft: FileEditorDraft = { baseText, version, baseLineEnding: lineEnding, lineEnding, text: baseText };
    set((state) => ({ drafts: { ...state.drafts, [key]: draft } }));
    return draft;
  },
  setText(key, text) {
    const existing = get().drafts[key];
    if (!existing || existing.text === text) return;
    set((state) => ({ drafts: { ...state.drafts, [key]: { ...existing, text } } }));
  },
  setLineEnding(key, lineEnding) {
    const existing = get().drafts[key];
    if (!existing || existing.lineEnding === lineEnding) return;
    const baseLineEnding = existing.baseLineEnding ?? existing.lineEnding;
    set((state) => ({ drafts: { ...state.drafts, [key]: { ...existing, baseLineEnding, lineEnding } } }));
  },
  revert(key) {
    const existing = get().drafts[key];
    if (!existing) return;
    const lineEnding = existing.baseLineEnding ?? existing.lineEnding;
    if (existing.text === existing.baseText && existing.lineEnding === lineEnding) return;
    set((state) => ({
      drafts: { ...state.drafts, [key]: { ...existing, text: existing.baseText, lineEnding } },
    }));
  },
  markSaved(key, savedText, version, savedLineEnding) {
    const existing = get().drafts[key];
    if (!existing) return;
    const baseLineEnding = savedLineEnding ?? existing.lineEnding;
    set((state) => ({
      drafts: { ...state.drafts, [key]: { ...existing, baseText: savedText, baseLineEnding, version } },
    }));
  },
  discard(key) {
    set((state) => {
      if (!state.drafts[key]) return state;
      const next = { ...state.drafts };
      delete next[key];
      return { drafts: next };
    });
  },
}));

export function recentCompletionPaths(workspace: { workspacePath: string; workspaceIdentity?: string }, activePath: string): string[] {
  const keyPrefix = getFileEditorDraftKey({ ...workspace, path: "" });
  const extension = (path: string) => path.split("/").pop()?.match(/\.[^.]+$/u)?.[0]?.toLowerCase();
  const activeExtension = extension(activePath);
  if (!activeExtension) return [];
  const { recentEditorKeys, drafts } = useFileEditorDraftStore.getState();
  return recentEditorKeys.filter((key) => key.startsWith(keyPrefix) && drafts[key])
    .map((key) => key.slice(keyPrefix.length))
    .filter((path) => path !== activePath && extension(path) === activeExtension && !isSecretFilePath(path))
    .slice(0, COMPLETION_CONTEXT_FILES);
}

/** Whether an unsaved draft exists for a file (for the tab's dirty dot). */
export function useIsFileDraftDirty(key: string | null): boolean {
  return useFileEditorDraftStore((state) => (key ? isDraftDirty(state.drafts[key]) : false));
}

/** The file editor handles ⌘F / ⌘G itself; window find commands leave it alone. */
export function isFocusInFileEditor(): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement;
  return Boolean(active && typeof active.closest === "function" && active.closest("[data-file-editor]"));
}
