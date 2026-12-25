/**
 * Cursor conversations as task bundles (specs/cli-task-commands.md, "/import"). Pure: the caller
 * reads Cursor's local chat database read-only and passes the JSON values of its `composerData:<id>`
 * and `bubbleId:<composerId>:<bubbleId>` rows. The shape is Cursor's private storage, not a
 * documented format: anything else is skipped and counted.
 */
import { buildTaskBundle, type TaskBundleEntryDraft } from "./task-bundle.js";
import type { TaskImportFileResult } from "./task-bundle-converters.js";

type JsonRecord = Record<string, unknown>;

const asRecord = (value: unknown): JsonRecord | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonRecord) : undefined;

const CURSOR_USER_BUBBLE = 1;
const CURSOR_ASSISTANT_BUBBLE = 2;

export interface CursorComposerSummary {
  composerId: string;
  title: string;
  createdAt?: number;
  updatedAt?: number;
  messageCount: number;
}

/** Parses a `composerData:<id>` value; undefined when it is not a composer record. */
export function readCursorComposer(value: unknown): (CursorComposerSummary & { bubbles: unknown[]; headers: Array<{ bubbleId: string; type?: number }> }) | undefined {
  const record = asRecord(value);
  const composerId = typeof record?.composerId === "string" ? record.composerId : undefined;
  if (!record || !composerId) return undefined;
  const bubbles = Array.isArray(record.conversation) ? record.conversation : [];
  const headers = (Array.isArray(record.fullConversationHeadersOnly) ? record.fullConversationHeadersOnly : [])
    .map(asRecord)
    .filter((header): header is JsonRecord => typeof header?.bubbleId === "string")
    .map((header) => ({ bubbleId: header.bubbleId as string, ...(typeof header.type === "number" ? { type: header.type } : {}) }));
  const time = (key: string) => (typeof record[key] === "number" && Number.isFinite(record[key]) ? (record[key] as number) : undefined);
  const createdAt = time("createdAt");
  const updatedAt = time("lastUpdatedAt") ?? createdAt;
  return {
    composerId,
    title: typeof record.name === "string" && record.name.trim() ? record.name.trim() : "Cursor conversation",
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    messageCount: bubbles.length > 0 ? bubbles.length : headers.length,
    bubbles,
    headers,
  };
}

/**
 * Converts one Cursor conversation: its bubbles in order (inline `conversation`, or the header list
 * with each bubble's own row). Type 1 is the user, type 2 the assistant; `toolFormerData.name`
 * becomes a tool entry.
 */
export function convertCursorConversation(input: {
  composer: unknown;
  bubbleRows?: ReadonlyMap<string, unknown>;
  now?: Date;
}): TaskImportFileResult {
  const composer = readCursorComposer(input.composer);
  if (!composer) return { ok: false, error: "This is not a Cursor conversation." };
  const bubbles =
    composer.bubbles.length > 0
      ? composer.bubbles
      : composer.headers.map((header) => input.bubbleRows?.get(header.bubbleId));
  const entries: TaskBundleEntryDraft[] = [];
  let skipped = 0;
  for (const raw of bubbles) {
    const bubble = asRecord(raw);
    const type = typeof bubble?.type === "number" ? bubble.type : undefined;
    const text = typeof bubble?.text === "string" ? bubble.text.trim() : "";
    const tool = asRecord(bubble?.toolFormerData);
    if (!bubble || (type !== CURSOR_USER_BUBBLE && type !== CURSOR_ASSISTANT_BUBBLE)) {
      skipped += 1;
      continue;
    }
    if (text) entries.push({ kind: type === CURSOR_USER_BUBBLE ? "user" : "assistant", text });
    if (type === CURSOR_ASSISTANT_BUBBLE && typeof tool?.name === "string" && tool.name.trim()) {
      entries.push({ kind: "tool", name: tool.name.trim(), subject: "", status: "completed" });
    }
    if (!text && !tool) skipped += 1;
  }
  if (!entries.some((entry) => entry.kind === "user" || entry.kind === "assistant")) {
    return { ok: false, error: "No messages found in this Cursor conversation." };
  }
  const bundle = buildTaskBundle({
    title: composer.title,
    exportedAt: input.now ?? new Date(),
    source: { kind: "cursor", app: "Cursor" },
    entries,
  });
  return {
    ok: true,
    format: "cursor",
    bundle,
    warnings: skipped > 0 ? [`${skipped} Cursor record${skipped === 1 ? " was" : "s were"} skipped.`] : [],
  };
}
