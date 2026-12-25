import { claudeExportBranches } from "./claude-data-export-branches.js";
import { TASK_IMPORT_MAX_MESSAGE_CHARS } from "./task-bundle-import.js";
import {
  CLAUDE_EXPORT_MAX_ROWS,
  CLAUDE_EXPORT_MAX_STAGED_BYTES,
  type ClaudeExportRow,
} from "./claude-data-export.js";
import {
  buildTaskBundle,
  redactExportText,
  TASK_BUNDLE_MAX_ENTRIES,
  TASK_BUNDLE_MAX_TEXT_CHARS,
  type TaskBundle,
  type TaskBundleEntryDraft,
} from "./task-bundle.js";

type RecordValue = Record<string, unknown>;
type Warnings = Map<string, number>;
export interface ConvertedClaudeExport {
  rows: ClaudeExportRow[];
  bundles: Map<string, TaskBundle>;
  bytes: number;
}
class ClaudeExportLimitError extends Error {}
const record = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;
const warn = (warnings: Warnings, category: string, count = 1) =>
  warnings.set(category, (warnings.get(category) ?? 0) + count);
const describe = (warnings: Warnings) =>
  [...warnings].map(([label, count]) => `${label}: ${count}.`);

function messageText(message: RecordValue): { entry?: TaskBundleEntryDraft; warnings: Warnings } {
  const warnings: Warnings = new Map();
  if (message.sender !== "human" && message.sender !== "assistant")
    throw new Error("A message has an unsupported sender; no role was inferred.");
  if (message.text !== undefined && typeof message.text !== "string")
    throw new Error("A legacy message text field is not a string.");
  if (message.content !== undefined && !Array.isArray(message.content))
    throw new Error("A message has an unsupported content layout.");
  const blocks: string[] = [];
  for (const raw of (message.content ?? []) as unknown[]) {
    const block = record(raw);
    if (block?.type === "text" && typeof block.text === "string") blocks.push(block.text);
    else if (block?.type === "thinking" || block?.type === "redacted_thinking")
      warn(warnings, "Reasoning blocks omitted");
    else if (block?.type === "tool_use" || block?.type === "tool_result")
      warn(warnings, "Tool records omitted; artifacts are not reconstructed");
    else warn(warnings, "Unsupported content blocks omitted");
  }
  const legacy = typeof message.text === "string" ? message.text : "";
  const blockText = blocks.join("\n");
  if (legacy.trim() && blockText.trim() && legacy.trim() !== blockText.trim())
    throw new Error("Legacy text and content blocks disagree; choose a non-ambiguous export.");
  let text = blockText.trim() ? blockText : legacy;
  if (message.attachments !== undefined && !Array.isArray(message.attachments))
    throw new Error("A message has an unsupported attachments layout.");
  for (const raw of (message.attachments ?? []) as unknown[]) {
    const attachment = record(raw);
    const extracted = attachment?.extracted_content;
    if (attachment && typeof extracted === "string" && extracted.trim()) {
      const name =
        typeof attachment.file_name === "string"
          ? attachment.file_name.replace(/[\r\n]/gu, " ").slice(0, 180)
          : "attachment";
      text += `\n\n[Imported attachment text: ${name}]\n${extracted}`;
      warn(warnings, "Attachments imported as text only; original files are not restored");
    } else warn(warnings, "Attachments without extracted text omitted");
  }
  if (text.length > TASK_BUNDLE_MAX_TEXT_CHARS)
    throw new Error("A message exceeds the import text limit.");
  if (!text.trim()) {
    warn(warnings, "Empty or unsupported-only messages omitted");
    return { warnings };
  }
  const timestamp = typeof message.created_at === "string" ? Date.parse(message.created_at) : NaN;
  const at = Number.isFinite(timestamp) && timestamp >= 0 ? timestamp : undefined;
  if (message.created_at !== undefined && at === undefined)
    warn(warnings, "Unsupported message timestamps omitted");
  return {
    entry: {
      kind: message.sender === "human" ? "user" : "assistant",
      text,
      ...(at !== undefined ? { at } : {}),
    },
    warnings,
  };
}

/** Recognized shapes only. Errors name structural categories, never message bodies. */
export function convertClaudeDataExport(value: unknown, now = new Date()): ConvertedClaudeExport {
  if (!Array.isArray(value))
    throw new Error("conversations.json must contain an array of conversations.");
  if (!value.length) throw new Error("The export contains no conversations.");
  if (value.length > CLAUDE_EXPORT_MAX_ROWS)
    throw new Error("The export has more than 1,000 conversations.");
  const rows: ClaudeExportRow[] = [],
    bundles = new Map<string, TaskBundle>();
  const ids = new Set<string>();
  for (const raw of value) {
    const id = record(raw)?.uuid;
    if (typeof id === "string" && id) {
      if (ids.has(id)) throw new Error("The export repeats a conversation ID; no copy was chosen.");
      ids.add(id);
    }
  }
  let bytes = 0;
  for (const [index, raw] of value.entries()) {
    const conversation = record(raw);
    const rawTitle =
      typeof conversation?.name === "string" && conversation.name.trim()
        ? conversation.name
        : "Untitled conversation";
    const title = redactExportText(rawTitle).slice(0, 460);
    let conversationId = "";
    try {
      if (
        !conversation ||
        typeof conversation.uuid !== "string" ||
        !conversation.uuid ||
        conversation.uuid.length > 200
      )
        throw new Error("The conversation has no supported unique ID.");
      conversationId = conversation.uuid;
      if (rawTitle.length > 460)
        throw new Error("The conversation title exceeds the import limit.");
      if (
        !Array.isArray(conversation.chat_messages) ||
        conversation.chat_messages.length > TASK_BUNDLE_MAX_ENTRIES
      )
        throw new Error(
          "The conversation has no supported message array or exceeds 5,000 messages.",
        );
      const messages = conversation.chat_messages.map((item) => {
        const object = record(item);
        if (!object) throw new Error("A message is not an object.");
        return object;
      });
      if (!messages.length) throw new Error("The conversation contains no messages.");
      const branches = claudeExportBranches(messages);
      const converted = messages.map(messageText);
      const pending: Array<{ row: ClaudeExportRow; bundle: TaskBundle; bytes: number }> = [];
      let pendingBytes = 0;
      for (const [branchIndex, path] of branches.entries()) {
        if (rows.length + pending.length >= CLAUDE_EXPORT_MAX_ROWS)
          throw new ClaudeExportLimitError(
            "The export produces more than 1,000 preview branches; use a smaller export.",
          );
        const entries: TaskBundleEntryDraft[] = [],
          warnings: Warnings = new Map();
        for (const messageIndex of path) {
          const item = converted[messageIndex]!;
          if (item.entry) entries.push(item.entry);
          for (const [label, count] of item.warnings) warn(warnings, label, count);
        }
        if (!entries.length) throw new Error("A branch contains no supported message text.");
        let previousKind = "",
          adjacentLength = 0;
        for (const entry of entries) {
          const length = "text" in entry ? entry.text.length : 0;
          adjacentLength = entry.kind === previousKind ? adjacentLength + 2 + length : length;
          previousKind = entry.kind;
          if (adjacentLength > TASK_IMPORT_MAX_MESSAGE_CHARS)
            throw new Error(
              "A message or adjacent same-role messages exceed the 100,000-character task import limit.",
            );
        }
        const branchTitle =
          branches.length > 1
            ? `${title} (branch ${branchIndex + 1} of ${branches.length})`
            : title;
        const bundle = buildTaskBundle({
          title: branchTitle,
          exportedAt: now,
          source: { kind: "claude-web", app: "Claude conversation export" },
          entries,
        });
        previousKind = "";
        adjacentLength = 0;
        for (const entry of bundle.entries) {
          const length = "text" in entry ? entry.text.length : 0;
          adjacentLength = entry.kind === previousKind ? adjacentLength + 2 + length : length;
          previousKind = entry.kind;
          if (adjacentLength > TASK_IMPORT_MAX_MESSAGE_CHARS)
            throw new Error(
              "Redacted message text exceeds the 100,000-character task import limit.",
            );
        }
        if (bundle.redaction.count)
          warn(warnings, "Values redacted by the existing import policy", bundle.redaction.count);
        const id = `${index}:${branchIndex}`;
        const row: ClaudeExportRow = {
          id,
          title: bundle.title,
          conversationId,
          branch: branchIndex + 1,
          messages: entries.length,
          excerpt: bundle.entries
            .filter((entry) => entry.kind === "user" || entry.kind === "assistant")
            .map((entry) => entry.text)
            .join("\n\n")
            .slice(0, 256),
          warnings: describe(warnings),
        };
        const size = new TextEncoder().encode(JSON.stringify(bundle)).byteLength;
        pendingBytes += size;
        if (bytes + pendingBytes > CLAUDE_EXPORT_MAX_STAGED_BYTES)
          throw new ClaudeExportLimitError(
            "Converted conversation data exceeds the 40 MiB review limit.",
          );
        pending.push({ row, bundle, bytes: size });
      }
      for (const item of pending) {
        rows.push(item.row);
        bundles.set(item.row.id, item.bundle);
        bytes += item.bytes;
      }
    } catch (error) {
      if (error instanceof ClaudeExportLimitError) throw error;
      rows.push({
        id: `${index}:invalid`,
        title,
        conversationId,
        branch: 0,
        messages: 0,
        excerpt: "",
        warnings: [],
        error: error instanceof Error ? error.message : "The conversation is unsupported.",
      });
    }
    if (rows.length > CLAUDE_EXPORT_MAX_ROWS)
      throw new Error(
        "The export produces more than 1,000 preview branches; use a smaller export.",
      );
    if (bytes > CLAUDE_EXPORT_MAX_STAGED_BYTES)
      throw new Error("Converted conversation data exceeds the 40 MiB review limit.");
  }
  return { rows, bundles, bytes };
}
