// Converts LSP responses into the port's 1-based, path-based results.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type {
  LspDiagnosticItem,
  LspLocationItem,
  LspSeverity,
  LspSymbolItem,
} from "@orvlet/contracts";
import { symbolKindName } from "./capabilities.js";
import { isRecord } from "./jsonrpc.js";

const MAX_LOCATIONS = 500;
const MAX_SYMBOLS = 300;
const MAX_HOVER_CHARS = 8 * 1024;
const MAX_LINE_TEXT_CHARS = 200;
const MAX_LINE_TEXT_FILES = 50;

const SEVERITIES: readonly LspSeverity[] = ["error", "warning", "information", "hint"];

export function uriToPath(uri: string): string | undefined {
  if (!uri.startsWith("file:")) return undefined;
  try {
    return fileURLToPath(uri);
  } catch {
    return undefined;
  }
}

interface RawRange {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

function readRange(value: unknown): RawRange | undefined {
  if (!isRecord(value) || !isRecord(value.start) || !isRecord(value.end)) return undefined;
  const { start, end } = value;
  if (
    typeof start.line !== "number" ||
    typeof start.character !== "number" ||
    typeof end.line !== "number" ||
    typeof end.character !== "number"
  ) {
    return undefined;
  }
  return {
    start: { line: start.line, character: start.character },
    end: { line: end.line, character: end.character },
  };
}

export function toDiagnosticItems(path: string, raw: readonly unknown[]): LspDiagnosticItem[] {
  const items: LspDiagnosticItem[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.message !== "string") continue;
    const range = readRange(entry.range);
    if (!range) continue;
    const severityIndex = typeof entry.severity === "number" ? entry.severity - 1 : 0;
    const code =
      typeof entry.code === "string" || typeof entry.code === "number" ? String(entry.code) : undefined;
    items.push({
      path,
      line: range.start.line + 1,
      character: range.start.character + 1,
      endLine: range.end.line + 1,
      endCharacter: range.end.character + 1,
      severity: SEVERITIES[severityIndex] ?? "error",
      message: entry.message,
      ...(typeof entry.source === "string" ? { source: entry.source } : {}),
      ...(code === undefined ? {} : { code }),
    });
  }
  return items;
}

/** Location | Location[] | LocationLink[] | null → locations with their line text. */
export async function toLocationItems(result: unknown): Promise<LspLocationItem[]> {
  const entries = Array.isArray(result) ? result : result ? [result] : [];
  const items: LspLocationItem[] = [];
  for (const entry of entries.slice(0, MAX_LOCATIONS)) {
    if (!isRecord(entry)) continue;
    const uri = typeof entry.uri === "string" ? entry.uri : entry.targetUri;
    const range = readRange(entry.range ?? entry.targetSelectionRange ?? entry.targetRange);
    const path = typeof uri === "string" ? uriToPath(uri) : undefined;
    if (!path || !range) continue;
    items.push({
      path,
      line: range.start.line + 1,
      character: range.start.character + 1,
      endLine: range.end.line + 1,
      endCharacter: range.end.character + 1,
    });
  }
  await attachLineText(items);
  return items;
}

async function attachLineText(items: LspLocationItem[]): Promise<void> {
  const files = new Map<string, string[] | undefined>();
  for (const item of items) {
    if (!files.has(item.path)) {
      if (files.size >= MAX_LINE_TEXT_FILES) continue;
      files.set(item.path, await readLines(item.path));
    }
    const text = files.get(item.path)?.[item.line - 1];
    if (text !== undefined) item.lineText = text.trim().slice(0, MAX_LINE_TEXT_CHARS);
  }
}

async function readLines(path: string): Promise<string[] | undefined> {
  try {
    return (await readFile(path, "utf8")).split(/\r?\n/u);
  } catch {
    return undefined;
  }
}

/** DocumentSymbol[] (hierarchical) or SymbolInformation[] → flat list with depth. */
export function toSymbolItems(result: unknown, fallbackPath?: string): LspSymbolItem[] {
  const items: LspSymbolItem[] = [];
  const visit = (entry: unknown, depth: number, container?: string) => {
    if (items.length >= MAX_SYMBOLS || !isRecord(entry) || typeof entry.name !== "string") return;
    let path = fallbackPath;
    let range = readRange(entry.selectionRange ?? entry.range);
    if (isRecord(entry.location)) {
      const uri = entry.location.uri;
      path = typeof uri === "string" ? (uriToPath(uri) ?? path) : path;
      range = readRange(entry.location.range) ?? range;
    }
    if (path && range) {
      const containerName =
        typeof entry.containerName === "string" && entry.containerName.length > 0
          ? entry.containerName
          : container;
      items.push({
        name: entry.name,
        kind: symbolKindName(entry.kind),
        path,
        line: range.start.line + 1,
        character: range.start.character + 1,
        depth,
        ...(typeof entry.detail === "string" && entry.detail.length > 0
          ? { detail: entry.detail }
          : {}),
        ...(containerName ? { containerName } : {}),
      });
    }
    if (Array.isArray(entry.children)) {
      for (const child of entry.children) visit(child, depth + 1, entry.name);
    }
  };
  if (Array.isArray(result)) for (const entry of result) visit(entry, 0);
  return items;
}

export function hoverToText(result: unknown): string | undefined {
  if (!isRecord(result)) return undefined;
  const parts: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === "string") {
      parts.push(value);
    } else if (isRecord(value) && typeof value.value === "string") {
      parts.push(
        typeof value.language === "string" ? "```" + value.language + "\n" + value.value + "\n```" : value.value,
      );
    }
  };
  if (Array.isArray(result.contents)) result.contents.forEach(add);
  else add(result.contents);
  const text = parts.join("\n\n").trim();
  if (text.length === 0) return undefined;
  return text.length > MAX_HOVER_CHARS ? `${text.slice(0, MAX_HOVER_CHARS)}\n…(truncated)` : text;
}

export interface RawTextEdit {
  range: RawRange;
  newText: string;
}

/** Collects text edits per file path from `changes` and `documentChanges`; other operations are reported. */
export function collectWorkspaceEdit(edit: unknown): {
  files: Map<string, RawTextEdit[]>;
  skipped: string[];
} {
  const files = new Map<string, RawTextEdit[]>();
  const skipped: string[] = [];
  const add = (uri: unknown, edits: unknown) => {
    const path = typeof uri === "string" ? uriToPath(uri) : undefined;
    if (!path || !Array.isArray(edits)) {
      skipped.push(`edits for ${String(uri)} (not a local file)`);
      return;
    }
    const list = files.get(path) ?? [];
    for (const raw of edits) {
      const range = isRecord(raw) ? readRange(raw.range) : undefined;
      if (range && isRecord(raw) && typeof raw.newText === "string") {
        list.push({ range, newText: raw.newText });
      }
    }
    files.set(path, list);
  };
  if (!isRecord(edit)) return { files, skipped };
  if (Array.isArray(edit.documentChanges)) {
    for (const change of edit.documentChanges) {
      if (!isRecord(change)) continue;
      if (typeof change.kind === "string") {
        const target = change.kind === "rename" ? `${String(change.oldUri)} → ${String(change.newUri)}` : String(change.uri);
        skipped.push(`file ${change.kind} ${target} (Orvlet does not perform file operations)`);
      } else if (isRecord(change.textDocument)) {
        add(change.textDocument.uri, change.edits);
      }
    }
  } else if (isRecord(edit.changes)) {
    for (const [uri, edits] of Object.entries(edit.changes)) add(uri, edits);
  }
  return { files, skipped };
}
