/**
 * Codex and legacy ZCode conversation import (specs/conversation-import-wizard.md, "Sixth
 * slice"). Pure and IO-free like the Claude Code planner beside it: callers supply file texts,
 * nothing is read or written here, and a malformed file is refused whole — no partial bundle.
 *
 * - Codex rollouts (`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<timestamp>-<id>.jsonl`): the
 *   record grammar documented in specs/task-bundles.md and mapped by `convertCodexSession`;
 *   this planner adds the wizard's strictness (every line must be a JSON object, a session
 *   identity is required) and a deterministic dedupe key.
 * - Legacy ZCode Agent task snapshots (`~/.zcode/v2/sessions/<workspaceHash>/<taskId>.json`):
 *   one JSON object `{ meta, messages[] }` per task.
 */
import {
  CLAUDE_CODE_IMPORT_MAX_FILES,
  CLAUDE_CODE_IMPORT_MAX_TOTAL_CHARS,
  claudeCodeContentHash,
  planClaudeCodeSessionImport,
  type ClaudeCodeImportPlan,
  type ClaudeCodeSessionFile,
  type ConvertedClaudeCodeSession,
} from "./claude-code-session-import.js";
import { convertCodexSession } from "./task-bundle-converters.js";
import { convertPiSessionStrict } from "./conversation-import-pi.js";
import {
  buildTaskBundle,
  TASK_BUNDLE_MAX_ENTRIES,
  TASK_BUNDLE_MAX_TEXT_CHARS,
  type TaskBundle,
  type TaskBundleEntryDraft,
} from "./task-bundle.js";

export { convertPiSessionStrict } from "./conversation-import-pi.js";

/** The wizard's import sources. Every other tool is refused (no source is offered for it). */
export const CONVERSATION_IMPORT_SOURCES = ["claude-code", "codex", "pi", "zcode"] as const;
export type ConversationImportSource = (typeof CONVERSATION_IMPORT_SOURCES)[number];

export const CONVERSATION_IMPORT_SOURCE_LABELS: Record<ConversationImportSource, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  pi: "Pi",
  zcode: "ZCode",
};

export type ConversationImportFile = ClaudeCodeSessionFile;
export type ConvertedConversation = ConvertedClaudeCodeSession;
export type ConversationImportPlan = ClaudeCodeImportPlan;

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

// ---------------------------------------------------------------- Codex

function codexMessageChars(payload: RecordValue): number {
  const content = Array.isArray(payload.content) ? payload.content : [];
  let total = 0;
  for (const part of content) {
    const value = record(part)?.text;
    if (typeof value === "string") total += value.length;
  }
  return total;
}

/**
 * Converts one Codex rollout file. Throws on any line that is not a JSON object, on a missing
 * session identity, and on any limit overrun (whole-file refusal). Record types the converter
 * does not map are omitted and counted, never guessed.
 */
export function convertCodexRolloutStrict(
  file: ConversationImportFile,
  now = new Date(),
): ConvertedConversation {
  const lines = file.text.split("\n").filter((line) => line.trim() !== "");
  if (lines.length === 0) throw new Error("The session file is empty.");
  const warnings = new Map<string, number>();
  const warn = (label: string) => warnings.set(label, (warnings.get(label) ?? 0) + 1);
  let sessionId = "";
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
    const payload = record(row.payload);
    if (row.type === "session_meta") {
      sessionId ||= text(payload?.id) ?? "";
      continue;
    }
    // Older rollouts open with a bare meta record `{ id, timestamp }`.
    if (index === 0 && row.type === undefined && text(row.id) && typeof row.timestamp === "string") {
      sessionId ||= text(row.id) ?? "";
      continue;
    }
    const item = row.type === "response_item" ? payload : row;
    if (!item) {
      warn("Records without a payload omitted");
      continue;
    }
    if (item.type === "message") {
      if (codexMessageChars(item) > TASK_BUNDLE_MAX_TEXT_CHARS)
        throw new Error("A message exceeds the import text limit; the whole session was refused.");
      if (item.role !== "user" && item.role !== "assistant") warn("Developer and system messages omitted");
    } else if (item.type === "reasoning") {
      warn("Reasoning omitted");
    } else if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
      warn("Tool results omitted; nothing was replayed");
    } else if (
      item.type !== "function_call" &&
      item.type !== "custom_tool_call" &&
      item.type !== "local_shell_call"
    ) {
      warn("Event and context records omitted");
    }
  }
  if (!sessionId)
    throw new Error("The rollout has no session identity; it cannot be imported idempotently.");
  const converted = convertCodexSession(file.text, now);
  if (!converted.ok) throw new Error(converted.error);
  if (converted.bundle.entries.length >= TASK_BUNDLE_MAX_ENTRIES)
    throw new Error("The session reaches the 5,000-entry limit; the whole session was refused.");
  return {
    sessionId,
    dedupeKey: `codex:${sessionId}:${claudeCodeContentHash(canonicalEntries(converted.bundle))}`,
    bundle: converted.bundle,
    warnings: warningList(warnings),
  };
}

// ---------------------------------------------------------------- Legacy ZCode Agent

function zcodeToolName(tool: RecordValue): string {
  const claudeCode = record(record(record(tool.raw)?._meta)?.claudeCode);
  return (
    text(claudeCode?.toolName) ??
    text(tool.toolName) ??
    text(tool.name) ??
    text(tool.kind) ??
    text(tool.title) ??
    "Tool"
  ).slice(0, 200);
}

function zcodeMessageText(message: RecordValue, index: number): string {
  const content = message.content;
  if (content !== undefined && content !== null && typeof content !== "string")
    throw new Error(`Message ${index + 1} has an unsupported content layout.`);
  if (typeof content === "string" && content.trim()) return content;
  // Some snapshots keep the visible text only in assistant parts.
  const parts = Array.isArray(message.parts) ? message.parts : [];
  return parts
    .map((part) => {
      const value = record(part);
      return value?.type === "content" && typeof value.content === "string" ? value.content : "";
    })
    .filter((part) => part.trim() !== "")
    .join("\n\n");
}

/** The task id a legacy snapshot names, falling back to its `<taskId>.json` file name. */
function zcodeSnapshotId(meta: RecordValue, name: string): string {
  const stem = (name.split(/[\\/]/u).pop() ?? "").replace(/\.json$/iu, "");
  return text(meta.taskId) ?? (stem && stem !== name ? stem : "");
}

/**
 * Converts one legacy ZCode Agent task snapshot. Throws (whole-file refusal) when the file is
 * not one JSON object with `meta` and `messages[]`, when a message has an unknown role or
 * content layout, when no task identity exists, or when a limit is exceeded.
 */
export function convertZcodeLegacySnapshotStrict(
  file: ConversationImportFile,
  now = new Date(),
): ConvertedConversation {
  if (file.text.trim() === "") throw new Error("The snapshot file is empty.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.text) as unknown;
  } catch {
    throw new Error("The snapshot is not valid JSON; it was refused whole.");
  }
  const root = record(parsed);
  const meta = record(root?.meta);
  if (!root || !meta || !Array.isArray(root.messages))
    throw new Error("The file is not a ZCode task snapshot (meta and messages are required).");
  const sessionId = zcodeSnapshotId(meta, file.name);
  if (!sessionId)
    throw new Error("The snapshot has no task id; it cannot be imported idempotently.");
  const warnings = new Map<string, number>();
  const warn = (label: string) => warnings.set(label, (warnings.get(label) ?? 0) + 1);
  const entries: TaskBundleEntryDraft[] = [];
  for (const [index, raw] of root.messages.entries()) {
    const message = record(raw);
    if (!message) throw new Error(`Message ${index + 1} is not a JSON object; the snapshot was refused.`);
    if (message.role !== "user" && message.role !== "assistant")
      throw new Error(`Message ${index + 1} has an unsupported role; no role was inferred.`);
    const at =
      typeof message.timestamp === "number" && Number.isFinite(message.timestamp) && message.timestamp >= 0
        ? Math.floor(message.timestamp)
        : undefined;
    const stamp = at !== undefined ? { at } : {};
    const body = zcodeMessageText(message, index);
    if (body.length > TASK_BUNDLE_MAX_TEXT_CHARS)
      throw new Error("A message exceeds the import text limit; the snapshot was refused.");
    if (body.trim()) entries.push({ kind: message.role, text: body, ...stamp });
    if (text(message.thought)) warn("Reasoning omitted");
    if (message.tools !== undefined && !Array.isArray(message.tools))
      throw new Error(`Message ${index + 1} has an unsupported tool layout.`);
    for (const rawTool of (message.tools as unknown[] | undefined) ?? []) {
      const tool = record(rawTool);
      if (!tool) throw new Error(`Message ${index + 1} has an unsupported tool entry.`);
      const name = zcodeToolName(tool);
      const title = text(tool.title);
      entries.push({
        kind: "tool",
        name,
        subject: title && title !== name ? title.slice(0, 500) : "",
        status: "unknown",
        ...stamp,
      });
      if (tool.result !== undefined || tool.output !== undefined || tool.content !== undefined)
        warn("Tool results omitted; nothing was replayed");
    }
    if (entries.length > TASK_BUNDLE_MAX_ENTRIES)
      throw new Error("The snapshot exceeds 5,000 entries; it was refused.");
  }
  if (!entries.some((entry) => entry.kind === "user" || entry.kind === "assistant"))
    throw new Error("The snapshot contains no supported message text.");
  const firstUser = entries.find((entry) => entry.kind === "user");
  const derived =
    firstUser && "text" in firstUser ? firstUser.text.replace(/\s+/gu, " ").trim().slice(0, 120) : "";
  const workspaceRoot = text(meta.workspacePath);
  const bundle = buildTaskBundle({
    title: (text(meta.title)?.trim().slice(0, 120) ?? derived) || "Imported ZCode session",
    exportedAt: now,
    source: { kind: "zcode", app: "ZCode" },
    entries,
    ...(workspaceRoot ? { workspaceRoot } : {}),
  });
  if (text(meta.model) || text(meta.provider) || text(meta.mode))
    warn("Model, provider and mode settings not carried");
  return {
    sessionId,
    dedupeKey: `zcode:${sessionId}:${claudeCodeContentHash(canonicalEntries(bundle))}`,
    bundle,
    warnings: warningList(warnings),
  };
}

// ---------------------------------------------------------------- Current ZCode (SQLite store)

/**
 * One session read from the current ZCode CLI store (`~/.zcode/cli/db/db.sqlite`, zai-org/ZCode
 * `apps/zcode-cli/packages/adapters/src/storage/session-store`): the `session` row's fields and
 * the session's `message` and `part` rows, each carrying its JSON `data` column verbatim and
 * already in the store's order (`sequence`, then `time_created`, then `id`). The Host reads
 * these from a private copy of the database; this converter never touches a file.
 */
export interface ZcodeDatabaseSessionRows {
  session: { id: string; title: string; directory: string; timeCreated: number; timeUpdated: number };
  messages: readonly { id: string; data: string }[];
  parts: readonly { id: string; messageId: string; data: string }[];
}

const ZCODE_DB_TOOL_STATUS: Record<string, "completed" | "failed"> = {
  completed: "completed",
  error: "failed",
};

function parseZcodeRow(data: string, what: string): RecordValue {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data) as unknown;
  } catch {
    throw new Error(`A ${what} row is not valid JSON; the whole session was refused.`);
  }
  const row = record(parsed);
  if (!row) throw new Error(`A ${what} row is not a JSON object; the whole session was refused.`);
  return row;
}

/**
 * Converts one current ZCode session (the `MessageInfo`/`MessagePart` JSON documented by
 * zai-org/ZCode `apps/zcode-cli/packages/contracts/src/interfaces/session-store.port.ts`).
 * Throws (whole-session refusal) when a message or part row is not a JSON object, a message
 * role is not `user`/`assistant`, a text part has no string text, a part has no type, or a
 * limit is exceeded. Visible text and tool calls (inert) are kept; reasoning, synthetic and
 * ignored text, attachments, tool results and timeline/step/compaction records are omitted and
 * counted. Model, provider and mode are never carried.
 */
export function convertZcodeDatabaseSessionStrict(
  rows: ZcodeDatabaseSessionRows,
  now = new Date(),
): ConvertedConversation {
  const sessionId = rows.session.id.trim();
  if (!sessionId) throw new Error("The session has no id; it cannot be imported idempotently.");
  const warnings = new Map<string, number>();
  const warn = (label: string) => warnings.set(label, (warnings.get(label) ?? 0) + 1);
  const partsByMessage = new Map<string, RecordValue[]>();
  const messageIds = new Set(rows.messages.map((message) => message.id));
  for (const part of rows.parts) {
    const value = parseZcodeRow(part.data, "part");
    if (typeof value.type !== "string" || value.type === "")
      throw new Error("A part has no type; the whole session was refused.");
    if (!messageIds.has(part.messageId)) {
      warn("Parts without a message omitted");
      continue;
    }
    const list = partsByMessage.get(part.messageId) ?? [];
    list.push(value);
    partsByMessage.set(part.messageId, list);
  }
  const entries: TaskBundleEntryDraft[] = [];
  let settingsSeen = false;
  for (const message of rows.messages) {
    const info = parseZcodeRow(message.data, "message");
    if (info.role !== "user" && info.role !== "assistant")
      throw new Error("A message has an unsupported role; no role was inferred.");
    const role = info.role;
    const time = record(info.time);
    const created = time?.created;
    const stamp =
      typeof created === "number" && Number.isFinite(created) && created >= 0
        ? { at: Math.floor(created) }
        : {};
    if (record(info.modelSelection) || text(info.modelId) || text(info.providerId) || text(info.mode))
      settingsSeen = true;
    if (role === "user" && info.synthetic === true) {
      warn("Synthetic and injected messages omitted");
      continue;
    }
    let pending: string[] = [];
    const flush = () => {
      const body = pending.join("\n\n");
      pending = [];
      if (!body.trim()) return;
      if (body.length > TASK_BUNDLE_MAX_TEXT_CHARS)
        throw new Error("A message exceeds the import text limit; the whole session was refused.");
      entries.push({ kind: role, text: body, ...stamp });
    };
    for (const part of partsByMessage.get(message.id) ?? []) {
      if (part.type === "text") {
        if (typeof part.text !== "string")
          throw new Error("A text part has no text; the whole session was refused.");
        if (part.synthetic === true || part.ignored === true) {
          warn("Synthetic and injected messages omitted");
          continue;
        }
        pending.push(part.text);
      } else if (part.type === "tool") {
        flush();
        const state = record(part.state);
        const title = text(state?.title);
        const name = (text(part.tool) ?? "Tool").slice(0, 200);
        entries.push({
          kind: "tool",
          name,
          subject: title && title !== name ? title.slice(0, 500) : "",
          status: ZCODE_DB_TOOL_STATUS[String(state?.status)] ?? "unknown",
          ...stamp,
        });
        if (state && (state.output !== undefined || state.error !== undefined))
          warn("Tool results omitted; nothing was replayed");
      } else if (part.type === "reasoning") {
        warn("Reasoning omitted");
      } else if (part.type === "file") {
        warn("Attachments omitted");
      } else {
        warn("Event and timeline records omitted");
      }
    }
    flush();
    if (entries.length > TASK_BUNDLE_MAX_ENTRIES)
      throw new Error("The session exceeds 5,000 entries; it was refused.");
  }
  if (!entries.some((entry) => entry.kind === "user" || entry.kind === "assistant"))
    throw new Error("The session contains no supported message text.");
  if (settingsSeen) warn("Model, provider and mode settings not carried");
  const firstUser = entries.find((entry) => entry.kind === "user");
  const derived =
    firstUser && "text" in firstUser ? firstUser.text.replace(/\s+/gu, " ").trim().slice(0, 120) : "";
  const workspaceRoot = text(rows.session.directory);
  const bundle = buildTaskBundle({
    title: (text(rows.session.title)?.trim().slice(0, 120) ?? derived) || "Imported ZCode session",
    exportedAt: now,
    source: { kind: "zcode", app: "ZCode" },
    entries,
    ...(workspaceRoot ? { workspaceRoot } : {}),
  });
  return {
    sessionId,
    dedupeKey: `zcode-db:${sessionId}:${claudeCodeContentHash(canonicalEntries(bundle))}`,
    bundle,
    warnings: warningList(warnings),
  };
}

/**
 * The import identity of a converted session (`<source>:<sessionId>`): one source session maps
 * to at most one task, whichever import path created it (specs/conversation-import-wizard.md,
 * "Seventh slice"). ZCode database sessions use `zcode-db`, distinct from legacy snapshots.
 */
export function conversationImportIdentity(source: ConversationImportSource | "zcode-db", sessionId: string): string {
  return `${source}:${sessionId}`;
}

// ---------------------------------------------------------------- planning

const CONVERTERS: Record<
  Exclude<ConversationImportSource, "claude-code">,
  (file: ConversationImportFile, now: Date) => ConvertedConversation
> = {
  codex: convertCodexRolloutStrict,
  pi: convertPiSessionStrict,
  zcode: convertZcodeLegacySnapshotStrict,
};

/**
 * Plans a batch import for any wizard source with the same guarantees as the Claude Code
 * planner: pure, input-preserving, whole-file refusals, and zero new bundles when re-planned
 * with the first run's dedupe keys.
 */
export function planConversationImport(
  source: ConversationImportSource,
  files: readonly ConversationImportFile[],
  alreadyImportedKeys: ReadonlySet<string>,
  now = new Date(),
): ConversationImportPlan {
  if (source === "claude-code") return planClaudeCodeSessionImport(files, alreadyImportedKeys, now);
  if (files.length > CLAUDE_CODE_IMPORT_MAX_FILES)
    throw new Error(`At most ${CLAUDE_CODE_IMPORT_MAX_FILES} session files can be imported at once.`);
  const convert = CONVERTERS[source];
  const plan: ConversationImportPlan = { toImport: [], skippedKeys: [], refused: [] };
  const seenInBatch = new Set<string>();
  let totalChars = 0;
  for (const file of files) {
    totalChars += file.text.length;
    if (totalChars > CLAUDE_CODE_IMPORT_MAX_TOTAL_CHARS) {
      plan.refused.push({ name: file.name, error: "The batch exceeds the 20 MiB import limit." });
      continue;
    }
    try {
      const converted = convert(file, now);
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
