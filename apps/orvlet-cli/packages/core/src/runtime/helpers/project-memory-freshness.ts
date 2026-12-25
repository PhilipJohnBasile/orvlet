// A running task follows the memory folder's revisions (specs/memory-review-corrections.md,
// "Ownership and event order"): before each model turn it compares the folder's revision and the
// local date with what its context was built from, reloads the index and pinned memories when
// either changed, and redacts recalled blocks of memories that were deleted, replaced, hidden or
// changed since they reached its history. The file store stays the only owner of the folder.

import { checkReviewFeedbackMemories } from "../../memory/review-feedback-checks.js";
import { MEMORY_RECALL_TOOL_NAME, modelMessageContentToText } from "@orvlet/contracts";

import { isRuntimeAttachmentEntry, type RuntimeMessageEntry } from "../../agent/message-history.js";
import { buildMemoryView, memoryContentRevision, redactRevokedRecalledBlocks } from "../../memory/memory-views.js";
import { FileMemoryStore } from "../../memory/store.js";
import { localDateKey } from "../../memory/temporal.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { loadProjectMemoryIndexContent } from "../methods/context.js";
import { loadPinnedMemoryContent } from "./project-memory-context.js";

type FreshnessRuntime = Pick<
  AgentRuntimeInternal,
  "memoryRoot" | "fileSystemPort" | "memoryIndexContent" | "memoryPinnedContent" | "messageHistory" | "logger" | "now"
> &
  Parameters<typeof loadProjectMemoryIndexContent>[0];

interface MemoryContextStamp {
  memoryRoot: string;
  revision: number;
  dateKey: string;
  /** A resume replaces the history object; its hydrated history is checked again. */
  history: object;
}

const stamps = new WeakMap<object, MemoryContextStamp>();

export type MemoryContextRefresh = "unchanged" | "recorded" | "reloaded" | "skipped";

/**
 * Called once per user turn before the request context is rebuilt. `justInitialized` means the
 * context was loaded in this turn: the stamp is recorded without a second load.
 */
export async function refreshProjectMemoryContext(
  runtime: FreshnessRuntime,
  options: { justInitialized?: boolean } = {},
): Promise<MemoryContextRefresh> {
  const memoryRoot = runtime.memoryRoot;
  if (!memoryRoot || !runtime.fileSystemPort) {
    stamps.delete(runtime);
    return "skipped";
  }
  const nowMs = runtime.now().getTime();
  const store = new FileMemoryStore({ fileSystem: runtime.fileSystemPort, rootDir: memoryRoot });
  let revision: number;
  try {
    revision = (await store.readState()).revision;
  } catch (error) {
    // Unreadable state: keep the previous context and try again next turn (the loaders fail closed).
    runtime.logger?.debug("Memory freshness check failed", {
      event: "memory.freshness.failed",
      module: "core.memory",
      error: error instanceof Error ? error.name : "unknown",
    });
    return "skipped";
  }
  const dateKey = localDateKey(nowMs);
  const stamped = stamps.get(runtime);
  const previous = stamped?.history === runtime.messageHistory ? stamped : undefined;
  const next: MemoryContextStamp = { memoryRoot, revision, dateKey, history: runtime.messageHistory };
  if (previous && previous.memoryRoot === memoryRoot && previous.revision === revision && previous.dateKey === dateKey) {
    return "unchanged";
  }
  if (options.justInitialized && !previous) {
    stamps.set(runtime, next);
    // A restored task's history may hold blocks of memories revoked while it was closed.
    if (revision > 0) await redactRevokedMemoryHistory(runtime, store);
    return "recorded";
  }
  runtime.memoryIndexContent = await loadProjectMemoryIndexContent(runtime, memoryRoot);
  runtime.memoryPinnedContent = await loadPinnedMemoryContent(runtime, memoryRoot);
  if (!previous || previous.revision !== revision || previous.memoryRoot !== memoryRoot) {
    await redactRevokedMemoryHistory(runtime, store);
  }
  stamps.set(runtime, next);
  // Counts only: memory names and text stay out of the logs.
  runtime.logger?.debug("Memory context refreshed", { event: "memory.freshness.reloaded", module: "core.memory", revision });
  return "reloaded";
}

function redactEntry(entry: RuntimeMessageEntry, current: ReadonlyMap<string, string>): RuntimeMessageEntry | undefined {
  if (isRuntimeAttachmentEntry(entry)) {
    if (entry.metadata.source !== "relevant_memory") return undefined;
    const redacted = redactRevokedRecalledBlocks(entry.content, current);
    return redacted.changed ? { ...entry, content: redacted.text } : undefined;
  }
  const message = entry.message;
  if (message.role !== "tool" || message.toolName !== MEMORY_RECALL_TOOL_NAME) return undefined;
  const redacted = redactRevokedRecalledBlocks(modelMessageContentToText(message.content), current);
  return redacted.changed ? { ...entry, message: { ...message, content: redacted.text } } : undefined;
}

/**
 * Replaces recalled blocks in the live history whose memory is no longer shown or changed since.
 * Returns how many history entries changed.
 */
export async function redactRevokedMemoryHistory(
  runtime: Pick<FreshnessRuntime, "messageHistory">,
  store: FileMemoryStore,
): Promise<number> {
  const entries = runtime.messageHistory.borrowReadOnlyRuntimeEntries();
  if (!entries.some((entry) => (isRuntimeAttachmentEntry(entry) ? entry.content : modelMessageContentToText(entry.message.content)).includes("<recalled_memory "))) {
    return 0;
  }
  const [records, state] = await Promise.all([store.list(), store.readState()]);
  const view = buildMemoryView(records, state.exclusions, await checkReviewFeedbackMemories(records, store.fileSystemPort));
  const current = new Map(view.shown.map((record) => [record.name, memoryContentRevision(record)]));
  let changed = 0;
  const next = entries.map((entry) => {
    const redacted = redactEntry(entry, current);
    if (!redacted) return entry;
    changed += 1;
    return redacted;
  });
  if (changed > 0) runtime.messageHistory.replaceMessages(next);
  return changed;
}
