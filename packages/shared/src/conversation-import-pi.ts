/**
 * Pi conversation import (specs/onboarding.md, "Welcome wizard", row 3197): strict, pure
 * conversion of one Pi session JSONL file into the existing versioned task bundle. Pi's session
 * home and layout are the ones specs/other-agent-usage.md already documents.
 */
import {
  claudeCodeContentHash,
  type ClaudeCodeSessionFile,
  type ConvertedClaudeCodeSession,
} from "./claude-code-session-import.js";
import {
  buildTaskBundle,
  TASK_BUNDLE_MAX_ENTRIES,
  TASK_BUNDLE_MAX_TEXT_CHARS,
  type TaskBundle,
  type TaskBundleEntryDraft,
} from "./task-bundle.js";

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

function canonicalEntries(bundle: TaskBundle): string {
  return bundle.entries
    .map((entry) =>
      entry.kind === "tool" ? `tool:${entry.name}:${entry.subject}` : `${entry.kind}:${entry.text}`,
    )
    .join("\n");
}

function warningList(warnings: Map<string, number>): string[] {
  return [...warnings].map(([label, count]) => `${label}: ${count}.`);
}

function piToolSubject(input: RecordValue | undefined): string {
  for (const key of ["command", "path", "pattern", "url", "query", "description"]) {
    const value = input?.[key];
    if (typeof value === "string" && value.trim()) return value.slice(0, 500);
  }
  return "";
}

/**
 * Converts one Pi session (`<PI_CODING_AGENT_DIR or ~/.pi/agent>/sessions/**`; the first line
 * is a `session` header with `id` and `cwd`, later lines are `message` records). Throws
 * (whole-file refusal) on a malformed line, a missing session identity, an unsupported message
 * role or content layout, or a limit overrun. Thinking, tool results and non-message records
 * are omitted and counted; tool calls become inert entries.
 */
export function convertPiSessionStrict(
  file: ClaudeCodeSessionFile,
  now = new Date(),
): ConvertedClaudeCodeSession {
  const lines = file.text.split("\n").filter((line) => line.trim() !== "");
  if (lines.length === 0) throw new Error("The Pi session file is empty.");
  const warnings = new Map<string, number>();
  const warn = (label: string) => warnings.set(label, (warnings.get(label) ?? 0) + 1);
  const entries: TaskBundleEntryDraft[] = [];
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
    if (row.type === "session") {
      sessionId ||= text(row.id) ?? "";
      cwd ||= text(row.cwd) ?? "";
      continue;
    }
    const message = record(row.message);
    if (row.type !== "message" || !message) {
      warn("Non-message records omitted");
      continue;
    }
    if (message.role === "toolResult") {
      warn("Tool results omitted; nothing was replayed");
      continue;
    }
    if (message.role !== "user" && message.role !== "assistant")
      throw new Error(`Line ${index + 1} has an unsupported message role; no role was inferred.`);
    const rawTimestamp = message.timestamp ?? row.timestamp;
    const timestamp =
      typeof rawTimestamp === "number"
        ? rawTimestamp
        : typeof rawTimestamp === "string"
          ? Date.parse(rawTimestamp)
          : NaN;
    const at = Number.isFinite(timestamp) && timestamp >= 0 ? Math.floor(timestamp) : undefined;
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
        if (block.text.trim()) {
          entries.push({
            kind: message.role === "user" ? "user" : "assistant",
            text: block.text,
            ...(at !== undefined ? { at } : {}),
          });
        }
      } else if (block?.type === "toolCall" && typeof block.name === "string" && block.name) {
        entries.push({
          kind: "tool",
          name: block.name.slice(0, 200),
          subject: piToolSubject(record(block.arguments)),
          status: "unknown",
          ...(at !== undefined ? { at } : {}),
        });
      } else if (block?.type === "thinking") {
        warn("Reasoning omitted");
      } else if (block?.type === "toolResult") {
        warn("Tool results omitted; nothing was replayed");
      } else {
        warn("Unsupported content blocks omitted");
      }
      if (entries.length > TASK_BUNDLE_MAX_ENTRIES)
        throw new Error("The session exceeds 5,000 entries; the whole session was refused.");
    }
  }
  if (!sessionId)
    throw new Error("The Pi session has no session identity; it cannot be imported idempotently.");
  if (!entries.some((entry) => entry.kind === "user" || entry.kind === "assistant"))
    throw new Error("The session contains no supported message text.");
  const firstUser = entries.find((entry) => entry.kind === "user");
  const title =
    firstUser && "text" in firstUser
      ? firstUser.text.replace(/\s+/gu, " ").trim().slice(0, 120)
      : "Imported Pi session";
  const bundle = buildTaskBundle({
    title: title || "Imported Pi session",
    exportedAt: now,
    source: { kind: "pi", app: "Pi" },
    entries,
    ...(cwd ? { workspaceRoot: cwd } : {}),
  });
  return {
    sessionId,
    dedupeKey: `pi:${sessionId}:${claudeCodeContentHash(canonicalEntries(bundle))}`,
    bundle,
    warnings: warningList(warnings),
    ...(cwd ? { sourceCwd: cwd } : {}),
  };
}
