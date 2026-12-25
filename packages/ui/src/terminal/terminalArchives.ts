// Archived closed terminal sessions (specs/terminal-workbench.md, "Archives"; row 2493). A closed
// tab's visible scrollback and note are kept per workspace; reopening starts a fresh shell in the
// same folder and writes the archived scrollback above it. Renderer-owned, bounded and local.
import { useSyncExternalStore } from "react";
import { createUuid } from "@orvlet/shared";
import { readTerminalBufferLines } from "@/terminal/terminalScrollbackSearch.js";
import type { TerminalInstanceEntry } from "@/terminal/terminalInstanceRegistry.js";

export interface TerminalArchive {
  id: string;
  workspaceKey: string;
  title: string;
  cwd: string;
  note: string;
  scrollback: string;
  closedAt: number;
}

/** Archived output kept per session; the terminal host keeps 512 KiB, this is a readable subset. */
export const TERMINAL_ARCHIVE_MAX_CHARS = 120_000;
/** Archives kept per workspace; the oldest is dropped. */
export const TERMINAL_ARCHIVE_MAX_PER_WORKSPACE = 20;

const KEY_PREFIX = "orvlet-terminal-archives:";
const archives = new Map<string, TerminalArchive[]>();
const listeners = new Set<() => void>();
let version = 0;

function storageKey(workspaceKey: string): string {
  return `${KEY_PREFIX}${workspaceKey}`;
}

function read(workspaceKey: string): TerminalArchive[] {
  const cached = archives.get(workspaceKey);
  if (cached) return cached;
  let list: TerminalArchive[] = [];
  try {
    const raw = globalThis.localStorage?.getItem(storageKey(workspaceKey));
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (Array.isArray(parsed)) {
      list = parsed
        .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
        .filter(
          (item) =>
            typeof item.id === "string" &&
            typeof item.title === "string" &&
            typeof item.scrollback === "string" &&
            typeof item.closedAt === "number",
        )
        .map((item) => ({
          id: item.id as string,
          workspaceKey,
          title: item.title as string,
          cwd: typeof item.cwd === "string" ? item.cwd : "",
          note: typeof item.note === "string" ? item.note : "",
          scrollback: item.scrollback as string,
          closedAt: item.closedAt as number,
        }));
    }
  } catch {
    list = [];
  }
  archives.set(workspaceKey, list);
  return list;
}

function write(workspaceKey: string, list: TerminalArchive[]): void {
  archives.set(workspaceKey, list);
  try {
    globalThis.localStorage?.setItem(storageKey(workspaceKey), JSON.stringify(list));
  } catch {
    // A full store keeps the in-memory list; the oldest archive is dropped on the next save.
  }
  version += 1;
  for (const listener of listeners) listener();
}

/** The scrollback text of a live terminal, trimmed of trailing blank lines. */
export function captureTerminalScrollback(entry: TerminalInstanceEntry): string {
  const lines = readTerminalBufferLines(entry.term);
  while (lines.length > 0 && !lines[lines.length - 1]!.trim()) lines.pop();
  return lines.join("\n").slice(-TERMINAL_ARCHIVE_MAX_CHARS);
}

export function saveTerminalArchive(input: {
  workspaceKey: string;
  title: string;
  cwd: string;
  note?: string;
  scrollback: string;
  now?: number;
}): TerminalArchive {
  const list = read(input.workspaceKey);
  const archive: TerminalArchive = {
    id: createUuid(),
    workspaceKey: input.workspaceKey,
    title: input.title,
    cwd: input.cwd,
    note: input.note ?? "",
    scrollback: input.scrollback.slice(-TERMINAL_ARCHIVE_MAX_CHARS),
    closedAt: input.now ?? Date.now(),
  };
  const next = [archive, ...list].slice(0, TERMINAL_ARCHIVE_MAX_PER_WORKSPACE);
  write(input.workspaceKey, next);
  return archive;
}

export function listTerminalArchives(workspaceKey: string): TerminalArchive[] {
  void version;
  return read(workspaceKey);
}

export function deleteTerminalArchive(workspaceKey: string, archiveId: string): void {
  write(
    workspaceKey,
    read(workspaceKey).filter((archive) => archive.id !== archiveId),
  );
}

/** The text written above a reopened shell: a one-line notice and the old scrollback. */
export function terminalArchivePrelude(archive: TerminalArchive, reopenedAt = Date.now()): string {
  const when = new Date(archive.closedAt).toLocaleString();
  const age = reopenedAt - archive.closedAt;
  const relative =
    age < 60_000
      ? "just now"
      : age < 3_600_000
        ? `${Math.round(age / 60_000)} min ago`
        : age < 86_400_000
          ? `${Math.round(age / 3_600_000)} h ago`
          : when;
  const title = archive.title.replace(/[\r\n]+/gu, " ").trim() || "Terminal";
  return `\u001b[2m──── Archived session "${title}" · closed ${relative} ────\u001b[0m\r\n${archive.scrollback}\r\n\u001b[2m──── End of archived scrollback · new shell below ────\u001b[0m\r\n`;
}

export function subscribeTerminalArchives(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useTerminalArchiveVersion(): number {
  return useSyncExternalStore(
    subscribeTerminalArchives,
    () => version,
    () => version,
  );
}
