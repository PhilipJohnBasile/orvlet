/**
 * Claude Code session import (specs/conversation-import-wizard.md, ledger row 1623 first slice).
 * Pure: callers supply file texts; nothing is read or written here, so sources stay byte-identical.
 * A malformed line refuses the whole file — no partial bundle is ever produced.
 */
import {
  buildTaskBundle,
  TASK_BUNDLE_MAX_ENTRIES,
  TASK_BUNDLE_MAX_TEXT_CHARS,
  type TaskBundle,
  type TaskBundleEntryDraft,
} from "./task-bundle.js";

export const CLAUDE_CODE_IMPORT_MAX_FILES = 200;
export const CLAUDE_CODE_IMPORT_MAX_TOTAL_CHARS = 20 * 1024 * 1024;

export interface ClaudeCodeSessionFile {
  /** Display name only (e.g. the .jsonl file name); never opened by this module. */
  name: string;
  text: string;
}

export interface ConvertedClaudeCodeSession {
  sessionId: string;
  dedupeKey: string;
  bundle: TaskBundle;
  warnings: string[];
  /**
   * The session's recorded working directory, unredacted, for the Host's dedupe lookup only
   * (the onboarding Sessions step keys its imported task by it); never stored in the bundle.
   */
  sourceCwd?: string;
}

export interface ClaudeCodeImportPlan {
  toImport: ConvertedClaudeCodeSession[];
  /** Dedupe keys skipped because a previous run already imported them. */
  skippedKeys: string[];
  refused: { name: string; error: string }[];
}

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;

/** cyrb53: a deterministic content fingerprint for dedupe only (not a security hash). */
export function claudeCodeContentHash(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16).padStart(8, "0")}${(h1 >>> 0).toString(16).padStart(8, "0")}`;
}

function toolSubject(input: unknown): string {
  const value = record(input);
  for (const key of ["file_path", "command", "pattern", "url", "query", "description"]) {
    const candidate = value?.[key];
    if (typeof candidate === "string" && candidate.trim()) return candidate.slice(0, 500);
  }
  return "";
}

/** Converts one Claude Code JSONL session. Throws on any malformed line (whole-file refusal). */
export function convertClaudeCodeSession(
  file: ClaudeCodeSessionFile,
  now = new Date(),
): ConvertedClaudeCodeSession {
  const lines = file.text.split("\n").filter((line) => line.trim() !== "");
  if (lines.length === 0) throw new Error("The session file is empty.");
  const entries: TaskBundleEntryDraft[] = [];
  const warnings = new Map<string, number>();
  const warn = (label: string) => warnings.set(label, (warnings.get(label) ?? 0) + 1);
  let sessionId = "";
  let cwd = "";
  for (const [index, line] of lines.entries()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      throw new Error(`Line ${index + 1} is not valid JSON; the whole session was refused.`);
    }
    const row = record(parsed);
    if (!row)
      throw new Error(`Line ${index + 1} is not a JSON object; the whole session was refused.`);
    if (typeof row.sessionId === "string" && row.sessionId) {
      if (sessionId && row.sessionId !== sessionId)
        throw new Error("The file mixes two session IDs; the whole session was refused.");
      sessionId = row.sessionId;
    }
    if (typeof row.cwd === "string" && row.cwd) cwd = row.cwd;
    const message = record(row.message);
    if (!message) {
      warn("Non-message records omitted");
      continue;
    }
    if (message.role !== "user" && message.role !== "assistant")
      throw new Error(`Line ${index + 1} has an unsupported message role; no role was inferred.`);
    const timestamp = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
    const at = Number.isFinite(timestamp) && timestamp >= 0 ? timestamp : undefined;
    const blocks: unknown[] =
      typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : Array.isArray(message.content)
          ? message.content
          : (() => {
              throw new Error(`Line ${index + 1} has an unsupported content layout.`);
            })();
    for (const raw of blocks) {
      const block = record(raw);
      if (block?.type === "text" && typeof block.text === "string") {
        if (block.text.length > TASK_BUNDLE_MAX_TEXT_CHARS)
          throw new Error(
            "A message exceeds the import text limit; the whole session was refused.",
          );
        if (block.text.trim())
          entries.push({
            kind: message.role === "user" ? "user" : "assistant",
            text: block.text,
            ...(at !== undefined ? { at } : {}),
          });
      } else if (block?.type === "tool_use" && typeof block.name === "string" && block.name) {
        entries.push({
          kind: "tool",
          name: block.name.slice(0, 200),
          subject: toolSubject(block.input),
          status: "unknown",
          ...(at !== undefined ? { at } : {}),
        });
      } else if (block?.type === "thinking" || block?.type === "redacted_thinking") {
        warn("Reasoning blocks omitted");
      } else if (block?.type === "tool_result") {
        warn("Tool results omitted; nothing was replayed");
      } else {
        warn("Unsupported content blocks omitted");
      }
      if (entries.length > TASK_BUNDLE_MAX_ENTRIES)
        throw new Error("The session exceeds 5,000 entries; the whole session was refused.");
    }
  }
  if (!sessionId)
    throw new Error("The session has no sessionId; it cannot be imported idempotently.");
  if (!entries.some((entry) => entry.kind === "user" || entry.kind === "assistant"))
    throw new Error("The session contains no supported message text.");
  const firstUser = entries.find((entry) => entry.kind === "user");
  const title =
    firstUser && "text" in firstUser
      ? firstUser.text.replace(/\s+/gu, " ").trim().slice(0, 120)
      : "Imported Claude Code session";
  const bundle = buildTaskBundle({
    title: title || "Imported Claude Code session",
    exportedAt: now,
    source: { kind: "claude-code", app: "Claude Code" },
    entries,
    ...(cwd ? { workspaceRoot: cwd } : {}),
  });
  const canonical = bundle.entries
    .map((entry) =>
      entry.kind === "tool" ? `tool:${entry.name}:${entry.subject}` : `${entry.kind}:${entry.text}`,
    )
    .join("\n");
  return {
    sessionId,
    dedupeKey: `claude-code:${sessionId}:${claudeCodeContentHash(canonical)}`,
    bundle,
    warnings: [...warnings].map(([label, count]) => `${label}: ${count}.`),
    ...(cwd ? { sourceCwd: cwd } : {}),
  };
}

/**
 * Plans a batch import. Pure and input-preserving: re-planning with the first run's dedupe keys
 * in `alreadyImportedKeys` yields zero new bundles (the second-run guarantee of row 1623).
 */
export function planClaudeCodeSessionImport(
  files: readonly ClaudeCodeSessionFile[],
  alreadyImportedKeys: ReadonlySet<string>,
  now = new Date(),
): ClaudeCodeImportPlan {
  if (files.length > CLAUDE_CODE_IMPORT_MAX_FILES)
    throw new Error(
      `At most ${CLAUDE_CODE_IMPORT_MAX_FILES} session files can be imported at once.`,
    );
  const plan: ClaudeCodeImportPlan = { toImport: [], skippedKeys: [], refused: [] };
  const seenInBatch = new Set<string>();
  let totalChars = 0;
  for (const file of files) {
    totalChars += file.text.length;
    if (totalChars > CLAUDE_CODE_IMPORT_MAX_TOTAL_CHARS) {
      plan.refused.push({ name: file.name, error: "The batch exceeds the 20 MiB import limit." });
      continue;
    }
    try {
      const converted = convertClaudeCodeSession(file, now);
      if (alreadyImportedKeys.has(converted.dedupeKey) || seenInBatch.has(converted.dedupeKey)) {
        plan.skippedKeys.push(converted.dedupeKey);
        continue;
      }
      seenInBatch.add(converted.dedupeKey);
      plan.toImport.push(converted);
    } catch (error) {
      plan.refused.push({
        name: file.name,
        error: error instanceof Error ? error.message : "The session is unsupported.",
      });
    }
  }
  return plan;
}
