/**
 * Workspace snapshots and symbol diff that fail closed (row 2963, specs/workspace-snapshots.md). A snapshot is a bounded,
 * content-addressed listing of a workspace (path, SHA-256, size, language, test file) with the function, class and type
 * symbols found in the files the extractor understands. Two snapshots compare into added, removed and changed files and
 * symbols. Fail closed: a snapshot that was cut (file or size limits), had unreadable files, or holds changed files whose
 * symbols could not be read says so, and an incomplete comparison never claims "nothing changed". Ported by design from the
 * author's earlier `snapshots.py`, `snapshot_diff.py` and `symbol_diff.py` (MIT, owner-authored); the code is
 * Orvlet's, and symbols come from line patterns, not a parser. Pure: walking the disk is the caller's
 * (`scripts/brain-mcp/workspace-walk.ts`).
 */
import { createHash } from "node:crypto";

export const SNAPSHOT_LIMITS = { maxFiles: 5_000, maxFileBytes: 2_000_000, maxSymbolsPerFile: 400 } as const;
export type SymbolKind = "function" | "class" | "type" | "constant";
export interface SymbolEntry { kind: SymbolKind; name: string; signature: string }
export interface FileEntry { path: string; sha256: string; bytes: number; language: string; test: boolean; symbols: SymbolEntry[] | null }
export interface SnapshotIssue { path: string | null; reason: string }
export interface WorkspaceSnapshot {
  version: 1;
  takenAt: string;
  files: FileEntry[];
  languages: Record<string, number>;
  testFiles: number;
  /** Why the file listing may be missing files (limits reached, unreadable files). Empty means the listing is complete. */
  incomplete: SnapshotIssue[];
  digest: string;
}

const EXTENSIONS: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript", js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python", swift: "swift", go: "go", rs: "rust", java: "java", kt: "kotlin", rb: "ruby", c: "c", h: "c", cpp: "cpp", md: "markdown", json: "json", yml: "yaml", yaml: "yaml", sh: "shell", css: "css", html: "html",
};
export const languageOf = (path: string): string => EXTENSIONS[path.split(".").pop()?.toLowerCase() ?? ""] ?? "other";
export const isTestFile = (path: string): boolean => /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[a-z]+$|(^|\/)test_[^/]+\.py$|_test\.(go|py)$/u.test(path);
export const sha256Hex = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** The declaration without its body: up to the first `{` or after `=>`, whitespace normalized. A body edit is not a signature change. */
const norm = (line: string) => {
  const flat = line.trim().replace(/\s+/gu, " ");
  const arrow = flat.indexOf("=>");
  const brace = flat.indexOf("{");
  const cut = [arrow >= 0 ? arrow + 2 : -1, brace].filter((index) => index >= 0);
  return (cut.length > 0 ? flat.slice(0, Math.min(...cut)) : flat).trim();
};
const TS_PATTERNS: [SymbolKind, RegExp][] = [
  ["function", /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/u],
  ["class", /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/u],
  ["type", /^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/u],
  ["function", /^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/u],
  ["constant", /^\s*export\s+const\s+([A-Za-z_$][\w$]*)\b/u],
];
const PY_PATTERNS: [SymbolKind, RegExp][] = [
  ["function", /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/u],
  ["class", /^\s*class\s+([A-Za-z_]\w*)/u],
];
const SWIFT_PATTERNS: [SymbolKind, RegExp][] = [
  ["function", /^\s*(?:@(?:MainActor|objc|discardableResult|inline\([^)]*\))\s+)*(?:(?:public|private|internal|fileprivate|open|final|static|class|override|mutating|nonmutating|convenience|required)\s+)*func\s+([A-Za-z_]\w*)/u],
  ["class", /^\s*(?:@(?:MainActor|objc)\s+)*(?:(?:public|private|internal|fileprivate|open|final)\s+)*(?:class|actor|extension)\s+([A-Za-z_]\w*)/u],
  ["type", /^\s*(?:(?:public|private|internal|fileprivate|open)\s+)*(?:struct|enum|protocol|typealias)\s+([A-Za-z_]\w*)/u],
];

/** Symbols the line patterns can read: TypeScript, JavaScript, Python and Swift. Null means this language is not read (unknown, not "none"). */
export function extractSymbols(path: string, source: string): SymbolEntry[] | null {
  const language = languageOf(path);
  const patterns = language === "typescript" || language === "javascript"
    ? TS_PATTERNS
    : language === "python"
      ? PY_PATTERNS
      : language === "swift"
        ? SWIFT_PATTERNS
        : null;
  if (!patterns) return null;
  const found = new Map<string, SymbolEntry>();
  for (const line of source.split("\n")) {
    for (const [kind, pattern] of patterns) {
      const match = pattern.exec(line);
      if (!match?.[1]) continue;
      const key = `${kind}:${match[1]}`;
      if (!found.has(key) && found.size < SNAPSHOT_LIMITS.maxSymbolsPerFile) found.set(key, { kind, name: match[1], signature: norm(line).slice(0, 200) });
      break;
    }
  }
  return [...found.values()];
}

export function buildSnapshot(files: readonly FileEntry[], incomplete: readonly SnapshotIssue[], takenAt = new Date().toISOString()): WorkspaceSnapshot {
  const sorted = [...files].sort((left, right) => left.path.localeCompare(right.path));
  const languages: Record<string, number> = {};
  for (const file of sorted) languages[file.language] = (languages[file.language] ?? 0) + 1;
  return {
    version: 1, takenAt, files: sorted, languages: Object.fromEntries(Object.entries(languages).sort()), testFiles: sorted.filter((file) => file.test).length, incomplete: [...incomplete],
    digest: sha256Hex(sorted.map((file) => `${file.path}\0${file.sha256}`).join("\n")),
  };
}

export interface SymbolChange { path: string; added: string[]; removed: string[]; signatureChanged: string[] }
export interface SnapshotComparison {
  added: string[];
  removed: string[];
  changed: string[];
  unchangedCount: number;
  symbols: SymbolChange[];
  /** Changed files whose symbols were not read (unsupported language), so their symbol changes are unknown. */
  symbolsUnknown: string[];
  /** Changed files whose content differs but whose symbols and signatures are identical: body edits. */
  bodyOnly: string[];
  complete: boolean;
  /** Why the comparison cannot be trusted as complete. */
  reasons: string[];
  /** True only when both snapshots are complete and nothing differs. Never true for an incomplete comparison. */
  noChange: boolean;
  summary: string;
}

export function compareSnapshots(before: WorkspaceSnapshot, after: WorkspaceSnapshot): SnapshotComparison {
  const reasons: string[] = [];
  for (const issue of before.incomplete) reasons.push(`earlier snapshot incomplete: ${issue.reason}${issue.path ? ` (${issue.path})` : ""}`);
  for (const issue of after.incomplete) reasons.push(`later snapshot incomplete: ${issue.reason}${issue.path ? ` (${issue.path})` : ""}`);
  const old = new Map(before.files.map((file) => [file.path, file]));
  const now = new Map(after.files.map((file) => [file.path, file]));
  const added = [...now.keys()].filter((path) => !old.has(path)).sort();
  const removed = [...old.keys()].filter((path) => !now.has(path)).sort();
  const changed = [...now.keys()].filter((path) => old.has(path) && old.get(path)!.sha256 !== now.get(path)!.sha256).sort();
  const symbols: SymbolChange[] = [];
  const symbolsUnknown: string[] = [];
  const bodyOnly: string[] = [];
  for (const path of changed) {
    const a = old.get(path)!.symbols;
    const b = now.get(path)!.symbols;
    if (!a || !b) { symbolsUnknown.push(path); continue; }
    const aMap = new Map(a.map((symbol) => [`${symbol.kind}:${symbol.name}`, symbol]));
    const bMap = new Map(b.map((symbol) => [`${symbol.kind}:${symbol.name}`, symbol]));
    const change: SymbolChange = {
      path, added: [...bMap.keys()].filter((key) => !aMap.has(key)).sort(), removed: [...aMap.keys()].filter((key) => !bMap.has(key)).sort(),
      signatureChanged: [...bMap.keys()].filter((key) => aMap.has(key) && aMap.get(key)!.signature !== bMap.get(key)!.signature).sort(),
    };
    if (change.added.length + change.removed.length + change.signatureChanged.length === 0) bodyOnly.push(path);
    else symbols.push(change);
  }
  if (symbolsUnknown.length > 0) reasons.push(`${symbolsUnknown.length} changed file(s) have symbols this extractor does not read`);
  const complete = reasons.length === 0;
  const differs = added.length + removed.length + changed.length > 0;
  const noChange = complete && !differs;
  const summary = `${added.length} added, ${removed.length} removed, ${changed.length} changed files; ${symbols.length} with symbol changes, ${bodyOnly.length} body-only${complete ? "" : `. INCOMPLETE: ${reasons.join("; ")}. Do not treat missing differences as "unchanged"`}.`;
  return { added, removed, changed, unchangedCount: [...now.keys()].filter((path) => old.has(path) && old.get(path)!.sha256 === now.get(path)!.sha256).length, symbols, symbolsUnknown, bodyOnly, complete, reasons, noChange, summary };
}
