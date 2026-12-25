/**
 * Task bundles (specs/task-bundles.md): the versioned, importable JSON file of one task.
 * Pure: no IO. The renderer builds and previews bundles; the Host validates them again with
 * `parseTaskBundle` before it creates a task, because the renderer is not trusted.
 */
import { z } from "zod";
import { taskBundleReceiptSchema } from "./task-bundle-receipt.js";
import type { ConversationRow } from "./orvlet-protocol-v4/index.js";
import { collectTaskBundleEntryDrafts } from "./task-bundle-rows.js";
export { taskBundleReceiptSchema, taskBundleReceiptParamsSchema, taskBundleReceiptPayload,
  taskBundleTranscriptDiffHash, TASK_BUNDLE_RECEIPT_MAX_AUDIT_ENTRIES,
  type TaskBundleReceipt, type TaskBundleReceiptParams } from "./task-bundle-receipt.js";
import { SECRET_REDACTION_MARKER, redactSecretText } from "./secret-text-redaction.js";

export const TASK_BUNDLE_FORMAT = "orvlet-task";
export const TASK_BUNDLE_VERSION = 1;
export const TASK_BUNDLE_MAX_ENTRIES = 5_000;
export const TASK_BUNDLE_MAX_TEXT_CHARS = 200_000;
export const TASK_BUNDLE_MAX_FILE_CHANGES = 2_000;
export const TASK_BUNDLE_MAX_TITLE_CHARS = 500;
export const TASK_BUNDLE_MAX_FILE_BYTES = 20 * 1024 * 1024;

const REDACTED = SECRET_REDACTION_MARKER;
const REDACTION_MARKERS = [REDACTED, "[USER_PATH]", "[EMAIL]"];
/**
 * The export redaction, the same one as Copy/Export and share links (`redactSecretText`,
 * specs/conversation-export.md): the shared feedback redaction plus common token shapes.
 */
export function redactExportText(text: string): string {
  return redactSecretText(text);
}

function countMarkers(text: string): number {
  let count = 0;
  for (const marker of REDACTION_MARKERS) {
    let index = text.indexOf(marker);
    while (index !== -1) {
      count += 1;
      index = text.indexOf(marker, index + marker.length);
    }
  }
  return count;
}

/** Redacts `text` and reports how many values were replaced (markers added by the redaction). */
export function redactWithCount(text: string): { text: string; count: number } {
  const redacted = redactExportText(text);
  return { text: redacted, count: Math.max(0, countMarkers(redacted) - countMarkers(text)) };
}

const textSchema = z.string().max(TASK_BUNDLE_MAX_TEXT_CHARS);
const shortTextSchema = z.string().max(4_000);
const timestampSchema = z.number().int().nonnegative().optional();

export const taskBundleToolStatusSchema = z.enum([
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
  "denied",
  "unknown",
]);

export const taskBundleFileChangeKindSchema = z.enum(["edit", "write", "delete", "move", "patch"]);

export const taskBundleEntrySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("user"), text: textSchema, at: timestampSchema }),
  z.strictObject({ kind: z.literal("assistant"), text: textSchema, at: timestampSchema }),
  z.strictObject({
    kind: z.literal("tool"),
    name: z.string().min(1).max(200),
    subject: shortTextSchema,
    status: taskBundleToolStatusSchema,
    at: timestampSchema,
    file: z
      .strictObject({
        path: shortTextSchema,
        change: taskBundleFileChangeKindSchema,
        additions: z.number().int().nonnegative().optional(),
        deletions: z.number().int().nonnegative().optional(),
      })
      .optional(),
  }),
  z.strictObject({
    kind: z.literal("subagent"),
    subagentType: z.string().min(1).max(200),
    status: z.string().max(40),
    text: textSchema,
    at: timestampSchema,
  }),
]);
export type TaskBundleEntry = z.infer<typeof taskBundleEntrySchema>;

export const taskBundleSourceKindSchema = z.enum(["orvlet", "claude-code", "claude-web", "codex", "cursor", "pi", "zcode"]);
export type TaskBundleSourceKind = z.infer<typeof taskBundleSourceKindSchema>;

export const taskBundleSchema = z.strictObject({
  format: z.literal(TASK_BUNDLE_FORMAT),
  version: z.literal(TASK_BUNDLE_VERSION),
  exportedAt: z.string().max(64),
  title: z.string().max(TASK_BUNDLE_MAX_TITLE_CHARS),
  source: z.strictObject({
    kind: taskBundleSourceKindSchema,
    app: z.string().min(1).max(60),
    appVersion: z.string().max(60).optional(),
  }),
  receipt: taskBundleReceiptSchema.optional(),
  settings: z
    .strictObject({
      provider: z.string().max(200).optional(),
      model: z.string().max(200).optional(),
      thoughtLevel: z.string().max(60).optional(),
      mode: z.string().max(60).optional(),
      agentProfile: z.string().max(200).optional(),
    })
    .optional(),
  redaction: z.strictObject({
    applied: z.boolean(),
    count: z.number().int().nonnegative(),
  }),
  entries: z.array(taskBundleEntrySchema).max(TASK_BUNDLE_MAX_ENTRIES),
  fileChanges: z
    .array(
      z.strictObject({
        path: shortTextSchema,
        additions: z.number().int().nonnegative(),
        deletions: z.number().int().nonnegative(),
        toolCalls: z.number().int().nonnegative(),
      }),
    )
    .max(TASK_BUNDLE_MAX_FILE_CHANGES),
});
export type TaskBundle = z.infer<typeof taskBundleSchema>;
export type TaskBundleSettings = NonNullable<TaskBundle["settings"]>;

/** The earlier JSON export of specs/conversation-export.md, accepted on import. */
const legacyConversationExportSchema = z.object({
  format: z.literal("orvlet-conversation"),
  version: z.literal(1),
  title: z.string().max(TASK_BUNDLE_MAX_TITLE_CHARS),
  exportedAt: z.string().max(64),
  redacted: z.literal(true),
  entries: z
    .array(
      z.union([
        z.object({ role: z.enum(["user", "assistant"]), text: textSchema, at: z.number().optional() }),
        z.object({
          role: z.literal("tool"),
          at: z.number().optional(),
          tool: z.object({
            name: z.string().min(1).max(200),
            status: z.string().max(40),
            summary: shortTextSchema,
            diff: z
              .object({
                filePath: shortTextSchema,
                additions: z.number().int().nonnegative(),
                deletions: z.number().int().nonnegative(),
              })
              .optional(),
          }),
        }),
        z.object({
          role: z.literal("subagent"),
          text: textSchema,
          subagentType: z.string().min(1).max(200),
          status: z.string().max(40),
          at: z.number().optional(),
        }),
      ]),
    )
    .max(TASK_BUNDLE_MAX_ENTRIES),
});

export type TaskBundleToolStatus = z.infer<typeof taskBundleToolStatusSchema>;

export function toolStatusOf(value: string): TaskBundleToolStatus {
  const parsed = taskBundleToolStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : "unknown";
}

/** Same pure row selection and status vocabulary for preview and authoritative signing. */
export function collectTaskBundleEntries(rows: readonly ConversationRow[]): TaskBundleEntryDraft[] {
  return collectTaskBundleEntryDrafts(rows, toolStatusOf);
}

function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "The file is not a valid task bundle.";
  const path = issue.path.length > 0 ? `${issue.path.map(String).join(".")}: ` : "";
  return `${path}${issue.message}`;
}

export type TaskBundleParseResult = { ok: true; bundle: TaskBundle } | { ok: false; error: string };

/**
 * Validates an untrusted value as a task bundle. A legacy conversation export is upgraded; a newer
 * version is refused with its number.
 */
export function parseTaskBundle(value: unknown): TaskBundleParseResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: "The file is not a task bundle (expected a JSON object)." };
  }
  const record = value as Record<string, unknown>;
  if (record.format === "orvlet-conversation") {
    const legacy = legacyConversationExportSchema.safeParse(value);
    if (!legacy.success) return { ok: false, error: firstIssue(legacy.error) };
    return { ok: true, bundle: upgradeLegacyConversationExport(legacy.data) };
  }
  if (record.format !== TASK_BUNDLE_FORMAT) {
    return { ok: false, error: "The file is not a task bundle (unknown format)." };
  }
  if (typeof record.version === "number" && record.version > TASK_BUNDLE_VERSION) {
    return {
      ok: false,
      error: `This task bundle was made by a newer Orvlet (version ${record.version}).`,
    };
  }
  const parsed = taskBundleSchema.safeParse(value);
  return parsed.success ? { ok: true, bundle: parsed.data } : { ok: false, error: firstIssue(parsed.error) };
}

function upgradeLegacyConversationExport(
  legacy: z.infer<typeof legacyConversationExportSchema>,
): TaskBundle {
  const entries: TaskBundleEntry[] = legacy.entries.map((entry): TaskBundleEntry => {
    const at = typeof entry.at === "number" && entry.at >= 0 ? Math.floor(entry.at) : undefined;
    if (entry.role === "tool") {
      const diff = entry.tool.diff;
      return {
        kind: "tool",
        name: entry.tool.name,
        subject: entry.tool.summary,
        status: toolStatusOf(entry.tool.status),
        ...(at !== undefined ? { at } : {}),
        ...(diff
          ? {
              file: {
                path: diff.filePath,
                change: "edit" as const,
                additions: diff.additions,
                deletions: diff.deletions,
              },
            }
          : {}),
      };
    }
    if (entry.role === "subagent") {
      return {
        kind: "subagent",
        subagentType: entry.subagentType,
        status: entry.status,
        text: entry.text,
        ...(at !== undefined ? { at } : {}),
      };
    }
    return { kind: entry.role, text: entry.text, ...(at !== undefined ? { at } : {}) };
  });
  return {
    format: TASK_BUNDLE_FORMAT,
    version: TASK_BUNDLE_VERSION,
    exportedAt: legacy.exportedAt,
    title: legacy.title,
    source: { kind: "orvlet", app: "Orvlet" },
    redaction: { applied: true, count: 0 },
    entries,
    fileChanges: summarizeFileChanges(entries),
  };
}

/** Per-path totals of the file entries, in first-seen order. */
export function summarizeFileChanges(entries: readonly TaskBundleEntry[]): TaskBundle["fileChanges"] {
  const byPath = new Map<string, TaskBundle["fileChanges"][number]>();
  for (const entry of entries) {
    if (entry.kind !== "tool" || !entry.file) continue;
    const current = byPath.get(entry.file.path) ?? {
      path: entry.file.path,
      additions: 0,
      deletions: 0,
      toolCalls: 0,
    };
    current.additions += entry.file.additions ?? 0;
    current.deletions += entry.file.deletions ?? 0;
    current.toolCalls += 1;
    byPath.set(entry.file.path, current);
    if (byPath.size >= TASK_BUNDLE_MAX_FILE_CHANGES) break;
  }
  return [...byPath.values()];
}

function relativeToRoot(path: string, root: string | undefined): string {
  if (!root) return path;
  const normalizedRoot = root.replace(/[\\/]+$/u, "");
  if (path === normalizedRoot) return ".";
  for (const separator of ["/", "\\"]) {
    if (path.startsWith(`${normalizedRoot}${separator}`)) return path.slice(normalizedRoot.length + 1);
  }
  return path;
}

function clampText(text: string, max = TASK_BUNDLE_MAX_TEXT_CHARS): string {
  return text.length > max ? `${text.slice(0, max - 14)}\n[truncated]` : text;
}

/** An entry before redaction; file paths may be absolute (they are made relative to the root). */
export type TaskBundleEntryDraft = TaskBundleEntry;

export interface BuildTaskBundleInput {
  title: string;
  exportedAt: Date;
  source?: TaskBundle["source"];
  settings?: TaskBundleSettings;
  entries: readonly TaskBundleEntryDraft[];
  /** The task's workspace root: file paths inside it are stored relative to it. */
  workspaceRoot?: string;
}

/**
 * Builds a redacted bundle. Every text, subject and path passes `redactExportText`; the number of
 * replaced values is `redaction.count`.
 */
export function buildTaskBundle(input: BuildTaskBundleInput): TaskBundle {
  let count = 0;
  const redact = (text: string, max?: number): string => {
    const result = redactWithCount(clampText(text, max));
    count += result.count;
    return result.text;
  };
  const entries: TaskBundleEntry[] = [];
  for (const draft of input.entries.slice(0, TASK_BUNDLE_MAX_ENTRIES)) {
    if (draft.kind === "tool") {
      const file = draft.file
        ? {
            ...draft.file,
            path: redact(relativeToRoot(draft.file.path, input.workspaceRoot), 4_000),
          }
        : undefined;
      entries.push({
        kind: "tool",
        name: draft.name.slice(0, 200) || "Tool",
        subject: redact(relativeToRoot(draft.subject, input.workspaceRoot), 4_000),
        status: draft.status,
        ...(draft.at !== undefined ? { at: draft.at } : {}),
        ...(file ? { file } : {}),
      });
    } else if (draft.kind === "subagent") {
      entries.push({ ...draft, text: redact(draft.text) });
    } else {
      entries.push({ ...draft, text: redact(draft.text) });
    }
  }
  const settings = input.settings
    ? Object.fromEntries(
        Object.entries(input.settings)
          .filter((pair): pair is [string, string] => typeof pair[1] === "string" && pair[1].trim() !== "")
          .map(([key, value]) => [key, redact(value, 200)]),
      )
    : undefined;
  return {
    format: TASK_BUNDLE_FORMAT,
    version: TASK_BUNDLE_VERSION,
    exportedAt: input.exportedAt.toISOString(),
    title: redact(input.title.replace(/\s+/gu, " ").trim(), TASK_BUNDLE_MAX_TITLE_CHARS) || "Untitled task",
    source: input.source ?? { kind: "orvlet", app: "Orvlet" },
    ...(settings && Object.keys(settings).length > 0 ? { settings } : {}),
    redaction: { applied: true, count },
    entries,
    fileChanges: summarizeFileChanges(entries),
  };
}

export function serializeTaskBundle(bundle: TaskBundle): string {
  return `${JSON.stringify(bundle, null, 2)}\n`;
}

/** Re-applies the redaction to a bundle read from another tool; returns the number of new redactions. */
export function redactTaskBundle(bundle: TaskBundle): TaskBundle {
  let count = 0;
  const redact = (text: string): string => {
    const result = redactWithCount(text);
    count += result.count;
    return result.text;
  };
  const entries = bundle.entries.map((entry): TaskBundleEntry => {
    if (entry.kind === "tool") {
      return {
        ...entry,
        subject: redact(entry.subject),
        ...(entry.file ? { file: { ...entry.file, path: redact(entry.file.path) } } : {}),
      };
    }
    return { ...entry, text: redact(entry.text) };
  });
  return {
    ...bundle,
    title: redact(bundle.title),
    entries,
    fileChanges: summarizeFileChanges(entries),
    redaction: { applied: true, count: bundle.redaction.count + count },
  };
}
