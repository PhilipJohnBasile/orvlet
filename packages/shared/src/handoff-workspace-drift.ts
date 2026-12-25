// Workspace and symbol drift in handoff briefs (specs/session-continuation-commands.md, row 1698).
// Pure functions for recording workspace head + touched symbols in a handoff brief and reporting
// drift (or fail-closed "unknown") when resumed.

export type HandoffSymbolKind = "function" | "class" | "interface" | "type" | "const" | "enum" | "struct";

export interface HandoffSymbolSignature {
  name: string;
  kind: HandoffSymbolKind;
  /** Deterministic hash of the normalized declaration header/signature. */
  signatureHash: string;
}

export interface HandoffWorkspaceMarker {
  version: 1;
  headSha: string | null;
  branch: string | null;
  dirty: boolean | null;
  /** Map of workspace-relative file path to deterministic content hash. */
  files: Record<string, string>;
  /** Map of workspace-relative file path to extracted top-level symbol signatures. */
  symbols: Record<string, HandoffSymbolSignature[]>;
}

export interface HandoffFileDrift {
  path: string;
  change: "added" | "modified" | "deleted";
  previousHash?: string;
  currentHash?: string;
}

export interface HandoffSymbolDrift {
  path: string;
  name: string;
  kind: HandoffSymbolKind;
  change: "added" | "modified" | "removed";
}

export interface HandoffDriftReport {
  status: "unchanged" | "changed" | "unknown";
  reason?: string;
  recordedHead: string | null;
  currentHead: string | null;
  headChanged: boolean;
  branchChanged: boolean;
  dirtyChanged: boolean;
  changedFiles: HandoffFileDrift[];
  symbolDiffs: HandoffSymbolDrift[];
  summary: string;
}

const HEX_SHA_RE = /^[0-9a-f]{40,64}$/iu;
const MARKER_PREFIX = "<!-- orvlet-handoff-marker: ";
const MARKER_SUFFIX = " -->";

/** Pure 64-bit FNV-1a hex digest for browser/preload-safe deterministic content & signature hashing. */
export function hashHandoffText(text: string): string {
  let h1 = 0xcbf29ce484222325n;
  let h2 = 0x84222325cbf29ce4n;
  const prime1 = 0x100000001b3n;
  const prime2 = 0x100000001b5n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < text.length; i += 1) {
    const code = BigInt(text.charCodeAt(i));
    h1 = ((h1 ^ code) * prime1) & mask;
    h2 = ((h2 ^ (code + BigInt(i & 0xff))) * prime2) & mask;
  }
  return `${h1.toString(16).padStart(16, "0")}${h2.toString(16).padStart(16, "0")}`;
}

const SYMBOL_PATTERNS: ReadonlyArray<{ kind: HandoffSymbolKind; regex: RegExp }> = [
  {
    kind: "function",
    regex:
      /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:pub\s+)?(?:func|function|def)\s+([A-Za-z_][A-Za-z0-9_]*)\s*([^{\n]*)/u,
  },
  {
    kind: "class",
    regex: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:final\s+)?class\s+([A-Za-z_][A-Za-z0-9_]*)\s*([^{\n]*)/u,
  },
  {
    kind: "interface",
    regex: /^\s*(?:export\s+)?interface\s+([A-Za-z_][A-Za-z0-9_]*)\s*([^{\n]*)/u,
  },
  {
    kind: "type",
    regex: /^\s*(?:export\s+)?type\s+([A-Za-z_][A-Za-z0-9_]*)\s*([^\n;]*)/u,
  },
  {
    kind: "enum",
    regex: /^\s*(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_][A-Za-z0-9_]*)\s*([^{\n]*)/u,
  },
  {
    kind: "struct",
    regex: /^\s*(?:pub\s+)?struct\s+([A-Za-z_][A-Za-z0-9_]*)\s*([^{\n]*)/u,
  },
  {
    kind: "const",
    regex: /^\s*export\s+(?:const|let)\s+([A-Za-z_][A-Za-z0-9_]*)\s*([=:][^\n;]*)/u,
  },
];

/** Extracts top-level symbol declarations and normalized signature hashes from a source file. */
export function extractWorkspaceSymbols(content: string): HandoffSymbolSignature[] {
  const byKey = new Map<string, HandoffSymbolSignature>();
  for (const rawLine of content.split(/\r?\n/u)) {
    for (const { kind, regex } of SYMBOL_PATTERNS) {
      const match = regex.exec(rawLine);
      if (!match) continue;
      const name = match[1]!;
      const rest = (match[2] ?? "").replace(/\s+/gu, " ").trim();
      const signatureHash = hashHandoffText(`${kind}:${name}:${rest}`);
      byKey.set(`${kind}:${name}`, { name, kind, signatureHash });
      break;
    }
  }
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name) || a.kind.localeCompare(b.kind));
}

/** Builds a normalized `HandoffWorkspaceMarker` from a workspace head and touched file contents. */
export function createHandoffWorkspaceMarker(input: {
  headSha: string | null | undefined;
  branch?: string | null | undefined;
  dirty?: boolean | null | undefined;
  fileContents?: Record<string, string>;
  fileHashes?: Record<string, string>;
  symbols?: Record<string, HandoffSymbolSignature[]>;
}): HandoffWorkspaceMarker {
  const headSha =
    typeof input.headSha === "string" && HEX_SHA_RE.test(input.headSha.trim())
      ? input.headSha.trim().toLowerCase()
      : null;
  const files: Record<string, string> = {};
  const symbols: Record<string, HandoffSymbolSignature[]> = {};

  const paths = new Set<string>([
    ...Object.keys(input.fileContents ?? {}),
    ...Object.keys(input.fileHashes ?? {}),
    ...Object.keys(input.symbols ?? {}),
  ]);
  for (const path of [...paths].sort()) {
    const content = input.fileContents?.[path];
    files[path] = input.fileHashes?.[path] ?? (content !== undefined ? hashHandoffText(content) : "");
    symbols[path] =
      input.symbols?.[path] ?? (content !== undefined ? extractWorkspaceSymbols(content) : []);
  }

  return {
    version: 1,
    headSha,
    branch: typeof input.branch === "string" && input.branch.trim() ? input.branch.trim() : null,
    dirty: typeof input.dirty === "boolean" ? input.dirty : null,
    files,
    symbols,
  };
}

/** Serializes a workspace marker into a handoff brief block. */
export function formatHandoffWorkspaceMarker(marker: HandoffWorkspaceMarker): string {
  const fileCount = Object.keys(marker.files).length;
  const symbolCount = Object.values(marker.symbols).reduce((sum, list) => sum + list.length, 0);
  const headLabel = marker.headSha ? marker.headSha.slice(0, 12) : "unknown";
  const branchLabel = marker.branch ?? "detached/unknown";
  const dirtyLabel = marker.dirty === null ? "unknown" : marker.dirty ? "dirty" : "clean";
  return [
    `Workspace snapshot: head ${headLabel} (${branchLabel}, ${dirtyLabel}), ${fileCount} tracked file(s), ${symbolCount} symbol(s).`,
    `${MARKER_PREFIX}${JSON.stringify(marker)}${MARKER_SUFFIX}`,
  ].join("\n");
}

/** Parses an embedded `HandoffWorkspaceMarker` from a handoff brief, or returns null when absent/invalid. */
export function parseHandoffWorkspaceMarker(text: string): HandoffWorkspaceMarker | null {
  const start = text.indexOf(MARKER_PREFIX);
  if (start < 0) return null;
  const end = text.indexOf(MARKER_SUFFIX, start + MARKER_PREFIX.length);
  if (end < 0) return null;
  try {
    const parsed = JSON.parse(text.slice(start + MARKER_PREFIX.length, end)) as Partial<HandoffWorkspaceMarker>;
    if (parsed?.version !== 1 || typeof parsed.files !== "object" || parsed.files === null) return null;
    if (typeof parsed.symbols !== "object" || parsed.symbols === null) return null;
    return {
      version: 1,
      headSha: typeof parsed.headSha === "string" && HEX_SHA_RE.test(parsed.headSha) ? parsed.headSha.toLowerCase() : null,
      branch: typeof parsed.branch === "string" ? parsed.branch : null,
      dirty: typeof parsed.dirty === "boolean" ? parsed.dirty : null,
      files: parsed.files as Record<string, string>,
      symbols: parsed.symbols as Record<string, HandoffSymbolSignature[]>,
    };
  } catch {
    return null;
  }
}

/**
 * Compares the workspace marker recorded in a handoff brief against the current workspace marker.
 * Fails closed as `"unknown"` whenever either marker or its `headSha` is missing/unreadable, never
 * silently assuming the workspace is unchanged.
 */
export function computeHandoffWorkspaceDrift(
  recorded: HandoffWorkspaceMarker | null | undefined,
  current: HandoffWorkspaceMarker | null | undefined,
): HandoffDriftReport {
  if (!recorded) {
    return {
      status: "unknown",
      reason: "The handoff brief has no recorded workspace marker.",
      recordedHead: null,
      currentHead: current?.headSha ?? null,
      headChanged: false,
      branchChanged: false,
      dirtyChanged: false,
      changedFiles: [],
      symbolDiffs: [],
      summary: "Workspace drift: unknown (the handoff brief has no recorded workspace marker).",
    };
  }
  if (!current) {
    return {
      status: "unknown",
      reason: "The current workspace state could not be inspected.",
      recordedHead: recorded.headSha,
      currentHead: null,
      headChanged: false,
      branchChanged: false,
      dirtyChanged: false,
      changedFiles: [],
      symbolDiffs: [],
      summary: "Workspace drift: unknown (the current workspace state could not be inspected).",
    };
  }
  if (!recorded.headSha || !current.headSha || recorded.dirty === null || current.dirty === null) {
    return {
      status: "unknown",
      reason: "Workspace head SHA or dirty state is unknown in the recorded or current snapshot.",
      recordedHead: recorded.headSha,
      currentHead: current.headSha,
      headChanged: false,
      branchChanged: false,
      dirtyChanged: false,
      changedFiles: [],
      symbolDiffs: [],
      summary:
        "Workspace drift: unknown (workspace head SHA or dirty state is missing in the recorded or current snapshot).",
    };
  }

  const headChanged = recorded.headSha !== current.headSha;
  const branchChanged = recorded.branch !== current.branch;
  const dirtyChanged = recorded.dirty !== current.dirty;

  const changedFiles: HandoffFileDrift[] = [];
  const allFiles = new Set([...Object.keys(recorded.files), ...Object.keys(current.files)]);
  for (const path of [...allFiles].sort()) {
    const prev = recorded.files[path];
    const next = current.files[path];
    if (prev === undefined && next !== undefined) {
      changedFiles.push({ path, change: "added", currentHash: next });
    } else if (prev !== undefined && next === undefined) {
      changedFiles.push({ path, change: "deleted", previousHash: prev });
    } else if (prev !== next) {
      changedFiles.push({ path, change: "modified", previousHash: prev, currentHash: next });
    }
  }

  const symbolDiffs: HandoffSymbolDrift[] = [];
  const allSymbolPaths = new Set([...Object.keys(recorded.symbols), ...Object.keys(current.symbols)]);
  for (const path of [...allSymbolPaths].sort()) {
    const prevList = recorded.symbols[path] ?? [];
    const nextList = current.symbols[path] ?? [];
    const prevMap = new Map(prevList.map((sym) => [`${sym.kind}:${sym.name}`, sym]));
    const nextMap = new Map(nextList.map((sym) => [`${sym.kind}:${sym.name}`, sym]));
    for (const [key, nextSym] of nextMap) {
      const prevSym = prevMap.get(key);
      if (!prevSym) {
        symbolDiffs.push({ path, name: nextSym.name, kind: nextSym.kind, change: "added" });
      } else if (prevSym.signatureHash !== nextSym.signatureHash) {
        symbolDiffs.push({ path, name: nextSym.name, kind: nextSym.kind, change: "modified" });
      }
    }
    for (const [key, prevSym] of prevMap) {
      if (!nextMap.has(key)) {
        symbolDiffs.push({ path, name: prevSym.name, kind: prevSym.kind, change: "removed" });
      }
    }
  }

  const changed =
    headChanged || branchChanged || dirtyChanged || changedFiles.length > 0 || symbolDiffs.length > 0;
  if (!changed) {
    return {
      status: "unchanged",
      recordedHead: recorded.headSha,
      currentHead: current.headSha,
      headChanged: false,
      branchChanged: false,
      dirtyChanged: false,
      changedFiles: [],
      symbolDiffs: [],
      summary: `Workspace drift: unchanged at head ${current.headSha.slice(0, 12)}.`,
    };
  }

  const parts: string[] = [];
  if (headChanged) {
    parts.push(`head ${recorded.headSha.slice(0, 12)} -> ${current.headSha.slice(0, 12)}`);
  }
  if (branchChanged) {
    parts.push(`branch ${recorded.branch ?? "detached"} -> ${current.branch ?? "detached"}`);
  }
  if (dirtyChanged) {
    parts.push(`working tree ${recorded.dirty ? "dirty" : "clean"} -> ${current.dirty ? "dirty" : "clean"}`);
  }
  if (changedFiles.length > 0) {
    parts.push(
      `${changedFiles.length} file(s) changed (${changedFiles.map((f) => `${f.path} [${f.change}]`).join(", ")})`,
    );
  }
  if (symbolDiffs.length > 0) {
    parts.push(
      `${symbolDiffs.length} symbol diff(s) (${symbolDiffs.map((s) => `${s.path}:${s.name} [${s.change}]`).join(", ")})`,
    );
  }

  return {
    status: "changed",
    recordedHead: recorded.headSha,
    currentHead: current.headSha,
    headChanged,
    branchChanged,
    dirtyChanged,
    changedFiles,
    symbolDiffs,
    summary: `Workspace drift: changed — ${parts.join("; ")}.`,
  };
}

/** Heading of the drift section the composer appends when a handoff brief is sent (row 1698). */
export const HANDOFF_DRIFT_HEADING = "### Workspace drift since this handoff";

/** Most touched files a handoff marker records. */
export const HANDOFF_MARKER_MAX_FILES = 40;

const EDIT_TOOL_RE = /write|edit|patch|replace|create|notebook/iu;
const PATH_INPUT_KEYS = ["file_path", "filePath", "path", "notebook_path"] as const;

/**
 * Workspace-relative paths named by the task's edit/write tool calls, in first-touched order.
 * Paths outside the workspace are dropped; nothing is read.
 */
export function collectHandoffTouchedPaths(
  messages: ReadonlyArray<{ parts: ReadonlyArray<unknown> }>,
  workspacePath: string,
  limit = HANDOFF_MARKER_MAX_FILES,
): string[] {
  const root = workspacePath.replace(/\\/gu, "/").replace(/\/+$/u, "");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const message of messages) {
    for (const raw of message.parts) {
      const part = raw as { type?: unknown; tool?: unknown; state?: { input?: unknown } };
      if (part?.type !== "tool" || typeof part.tool !== "string" || !EDIT_TOOL_RE.test(part.tool)) continue;
      const input = part.state?.input;
      if (typeof input !== "object" || input === null) continue;
      for (const key of PATH_INPUT_KEYS) {
        const value = (input as Record<string, unknown>)[key];
        if (typeof value !== "string" || !value.trim()) continue;
        const normalized = value.trim().replace(/\\/gu, "/");
        let relative: string | null = null;
        if (normalized.startsWith(`${root}/`)) relative = normalized.slice(root.length + 1);
        else if (!normalized.startsWith("/") && !/^[A-Za-z]:\//u.test(normalized)) relative = normalized.replace(/^\.\//u, "");
        if (!relative || relative.split("/").includes("..")) continue;
        if (!seen.has(relative)) {
          seen.add(relative);
          out.push(relative);
          if (out.length >= limit) return out;
        }
        break;
      }
    }
  }
  return out;
}

/** True when the text already carries a drift section (the check runs once per message). */
export function hasHandoffDriftSection(text: string): boolean {
  return text.includes(HANDOFF_DRIFT_HEADING);
}

/** Appends the drift section to an outgoing handoff brief. */
export function appendHandoffDriftSection(text: string, report: HandoffDriftReport): string {
  if (hasHandoffDriftSection(text)) return text;
  return `${text.replace(/\s+$/u, "")}\n\n${HANDOFF_DRIFT_HEADING}\n${report.summary}`;
}
