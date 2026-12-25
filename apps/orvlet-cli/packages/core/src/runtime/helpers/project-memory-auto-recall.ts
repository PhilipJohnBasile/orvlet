// Automatic memory recall at the start of a user turn (specs/memory-auto-recall.md). The file
// memory store owns the folder and `.memory-vectors.json`; this step reads them, asks the Host's
// local encoder for similarities (and its baseline for unrelated text) within a deadline, and then,
// at the commit point just before the user's message joins the history, adds the chosen memories as
// one `relevant_memory` reminder, shows a "Recalled from memory" marker and records usage. It never
// fails the turn: any error means nothing is recalled for that turn.

import { checkReviewFeedbackMemories } from "../../memory/review-feedback-checks.js";
import {
  MEMORY_RECALL_TOOL_NAME,
  SessionEventType,
  modelMessageContentToText,
  type MemoryRecallMatch,
  type MemoryRecalledPayload,
  type TraceContext,
} from "@orvlet/contracts";

import { isRuntimeAttachmentEntry } from "../../agent/message-history.js";
import { traceContextToLogContext } from "../deps.js";
import {
  AUTO_RECALL_ENCODE_MAX,
  autoRecallQuery,
  autoRecallQueryTerms,
  autoRecallSummary,
  formatAutoRecallReminder,
  recalledMemoryNamesIn,
  selectAutoRecallMemories,
  type AutoRecallMode,
} from "../../memory/auto-recall.js";
import { memorySimilarityScores } from "../../memory/hybrid-recall.js";
import { buildMemoryView } from "../../memory/memory-views.js";
import type { MemoryRecord } from "../../memory/record.js";
import { FileMemoryStore } from "../../memory/store.js";
import type { AgentRuntimeInternal } from "../internal.js";

/** Encoding waits at most this long; then the turn recalls by keywords only. */
export const AUTO_RECALL_DEADLINE_MS = 4_000;

type AutoRecallRuntime = Pick<
  AgentRuntimeInternal,
  | "config"
  | "memoryRoot"
  | "fileSystemPort"
  | "knowledgeSearchPort"
  | "memoryPinnedContent"
  | "messageHistory"
  | "sessionId"
  | "logger"
  | "createEvent"
  | "appendEvent"
>;

export interface AutoRecallTurnInput {
  /** The text the user typed (not an expanded command template). */
  message: string;
  /** Outside content added by a program (specs/acp.md, "External content"). */
  external: boolean;
  /** Model-only input such as a goal continuation. */
  modelOnly: boolean;
  /** A private `!!` command. */
  privateShell: boolean;
  /** A message that is only a `!command`. */
  shellOnly: boolean;
  traceContext: TraceContext;
  abortSignal?: AbortSignal;
  /** Encoding deadline; tests shorten it. */
  deadlineMs?: number;
}

export interface AutoRecallResult {
  names: string[];
  /** Why each of `names` qualified (same order). */
  matchedBy: MemoryRecallMatch[];
  mode: AutoRecallMode;
  pending: number;
  body: string;
  /** Review-feedback memories (row 1714): the comment, commit and match that caused each recall. */
  provenance?: string[];
  /** The task that wrote each of `names` (same order); absent for a memory the user wrote (row 1873). */
  sourceTasks?: Array<string | null>;
}

/** A read-only profile writes nothing in the background (specs/dots.md, "No background writes"). */
function isReadOnlyProfile(runtime: Pick<AutoRecallRuntime, "config">): boolean {
  return runtime.config.agentProfile?.readOnly === true;
}

/** True when this turn may recall: the setting is on, memory is on, and the input is the user's own. */
export function isAutoRecallTurn(
  runtime: Pick<AutoRecallRuntime, "config" | "memoryRoot" | "fileSystemPort">,
  input: Pick<AutoRecallTurnInput, "external" | "modelOnly" | "privateShell" | "shellOnly">,
): boolean {
  return (
    runtime.config.memory?.autoRecall === true &&
    Boolean(runtime.memoryRoot) &&
    Boolean(runtime.fileSystemPort) &&
    !input.external &&
    !input.modelOnly &&
    !input.privateShell &&
    !input.shellOnly
  );
}

/**
 * Memories whose blocks the model already has: the pinned memories loaded into the request
 * context, earlier automatic recalls and MemoryRecall results still in the live history.
 */
export function memoryNamesInContext(
  runtime: Pick<AutoRecallRuntime, "memoryPinnedContent" | "messageHistory">,
): Set<string> {
  const names = new Set(recalledMemoryNamesIn(runtime.memoryPinnedContent ?? ""));
  for (const entry of runtime.messageHistory.borrowReadOnlyRuntimeEntries()) {
    if (isRuntimeAttachmentEntry(entry)) {
      if (entry.metadata.source === "relevant_memory") {
        for (const name of recalledMemoryNamesIn(entry.content)) names.add(name);
      }
      continue;
    }
    if (entry.message.role === "tool" && entry.message.toolName === MEMORY_RECALL_TOOL_NAME) {
      for (const name of recalledMemoryNamesIn(modelMessageContentToText(entry.message.content))) names.add(name);
    }
  }
  return names;
}

async function similaritiesWithinDeadline(
  runtime: AutoRecallRuntime,
  input: AutoRecallTurnInput,
  memoryRoot: string,
  records: readonly MemoryRecord[],
  listedAtMs: number,
): Promise<{ similarities: Map<string, number>; vectors: Map<string, readonly number[]>; baseline?: number } | null> {
  const port = runtime.knowledgeSearchPort;
  const fileSystem = runtime.fileSystemPort;
  if (!port?.embed || !fileSystem) return null;
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (input.abortSignal?.aborted) return null;
  input.abortSignal?.addEventListener("abort", abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, input.deadlineMs ?? AUTO_RECALL_DEADLINE_MS);
  });
  try {
    return await Promise.race([
      memorySimilarityScores({
        fileSystem,
        memoryRoot,
        records,
        query: autoRecallQuery(input.message),
        // Aborting the request also tells the Host to stop the encoder (interaction/embedTextsCancelled).
        embed: (texts, purpose) =>
          port.embed!({ sessionId: String(runtime.sessionId), texts, ...(purpose ? { purpose } : {}), abortSignal: controller.signal }),
        maxEncode: AUTO_RECALL_ENCODE_MAX,
        calibrate: true,
        listedAtMs,
        // A read-only profile writes nothing in the background (specs/dots.md).
        persistCache: !isReadOnlyProfile(runtime),
      }).catch(() => null),
      deadline,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    input.abortSignal?.removeEventListener("abort", abort);
  }
}

/** The memories that clearly match the user's message, or undefined when none is added. */
export async function recallRelevantMemories(
  runtime: AutoRecallRuntime,
  input: AutoRecallTurnInput,
): Promise<AutoRecallResult | undefined> {
  if (!isAutoRecallTurn(runtime, input)) return undefined;
  if (autoRecallQueryTerms(input.message).length === 0) return undefined;
  const memoryRoot = runtime.memoryRoot!;
  const store = new FileMemoryStore({
    fileSystem: runtime.fileSystemPort!,
    rootDir: memoryRoot,
    ...(input.abortSignal ? { signal: input.abortSignal } : {}),
  });
  // Deletions from this moment on are respected by the vector cache write (specs/memory-auto-recall.md).
  const listedAtMs = Date.now();
  const [all, state] = await Promise.all([store.list(), store.readState()]);
  // Hidden, deleted and replaced memories are never recalled (specs/memory-review-corrections.md).
  const view = buildMemoryView(all, state.exclusions, await checkReviewFeedbackMemories(all, store.fileSystemPort, input.abortSignal));
  const records = view.shown;
  const excludeNames = memoryNamesInContext(runtime);
  if (records.every((record) => excludeNames.has(record.name))) return undefined;
  // Every memory is passed so the shared vector cache keeps the ones already in context.
  const scores = await similaritiesWithinDeadline(runtime, input, memoryRoot, records, listedAtMs);
  const similarities = scores?.similarities ?? null;
  const mode: AutoRecallMode = similarities ? "hybrid" : "keywords";
  const pending = similarities ? Math.max(0, records.length - similarities.size) : 0;
  const nowMs = Date.now();
  const ranked = selectAutoRecallMemories({
    records,
    message: input.message,
    similarities,
    vectors: scores?.vectors ?? null,
    ...(scores?.baseline === undefined ? {} : { baseline: scores.baseline }),
    usage: state.usage,
    nowMs,
    excludeNames,
  });
  const reminder = formatAutoRecallReminder({ ranked, mode, pending, view, nowMs });
  if (!reminder) return undefined;
  const provenance = reminder.names.flatMap((name) => {
    const line = view.reviewProvenance.get(name);
    return line ? [`${name}: ${line}`] : [];
  });
  const originByName = new Map(records.map((record) => [record.name, record.originSessionId ?? null] as const));
  const sourceTasks = reminder.names.map((name) => originByName.get(name) ?? null);
  return {
    names: reminder.names,
    matchedBy: reminder.matchedBy,
    mode,
    pending,
    body: reminder.body,
    ...(provenance.length ? { provenance } : {}),
    ...(sourceTasks.some((task) => task !== null) ? { sourceTasks } : {}),
  };
}

async function recordRecallUsage(runtime: AutoRecallRuntime, input: AutoRecallTurnInput, names: readonly string[]): Promise<void> {
  // A read-only profile writes nothing in the background (specs/dots.md).
  if (isReadOnlyProfile(runtime) || !runtime.memoryRoot || !runtime.fileSystemPort) return;
  const store = new FileMemoryStore({ fileSystem: runtime.fileSystemPort, rootDir: runtime.memoryRoot });
  // Usage only slows episodic decay; a failed write must not cost the user the recall.
  await store.recordRecall(names).catch((error: unknown) => {
    runtime.logger?.debug("Memory recall usage could not be recorded", {
      ...traceContextToLogContext(input.traceContext),
      event: "memory.auto_recall.usage_failed",
      module: "core.memory",
      error: error instanceof Error ? error.name : "unknown",
    });
  });
}

/**
 * Runs automatic recall for one user turn. The caller invokes it immediately before the user's
 * message joins the history (specs/memory-auto-recall.md, "Commit point"): after the search, and only
 * when the turn has not been stopped, it adds the `relevant_memory` reminder, appends the
 * `memory_recalled` event for the marker and records usage, in that order.
 */
export async function injectRelevantMemoryReminder(
  runtime: AutoRecallRuntime,
  input: AutoRecallTurnInput,
): Promise<AutoRecallResult | undefined> {
  if (!isAutoRecallTurn(runtime, input)) return undefined;
  const startedAt = Date.now();
  let result: AutoRecallResult | undefined;
  try {
    result = await recallRelevantMemories(runtime, input);
  } catch (error) {
    // Counts and error kinds only: memory names and the user's message stay out of the logs.
    runtime.logger?.debug("Automatic memory recall failed", {
      ...traceContextToLogContext(input.traceContext),
      event: "memory.auto_recall.failed",
      module: "core.memory",
      error: error instanceof Error ? error.name : "unknown",
    });
    return undefined;
  }
  // Stopped while searching: nothing is committed, so no reminder can outlive its turn.
  if (!result || input.abortSignal?.aborted) return undefined;
  runtime.messageHistory.addAttachment("relevant_memory", result.body);
  runtime.logger?.debug("Relevant memories recalled", {
    ...traceContextToLogContext(input.traceContext),
    event: "memory.auto_recall.completed",
    module: "core.memory",
    count: result.names.length,
    mode: result.mode,
    pending: result.pending,
    durationMs: Date.now() - startedAt,
  });
  const payload: MemoryRecalledPayload = {
    names: result.names,
    matchedBy: result.matchedBy,
    mode: result.mode,
    pending: result.pending,
    // The marker names the review comment, commit and symbol match of review-feedback memories (row 1714).
    summary: [autoRecallSummary(result.names, result.matchedBy), ...(result.provenance ?? [])].join(". "),
    ...(result.sourceTasks ? { sourceTasks: result.sourceTasks } : {}),
  };
  try {
    await runtime.appendEvent(
      runtime.createEvent(SessionEventType.MemoryRecalled, payload, input.traceContext),
      input.traceContext,
    );
  } catch (error) {
    runtime.logger?.debug("Memory recall marker could not be recorded", {
      ...traceContextToLogContext(input.traceContext),
      event: "memory.auto_recall.marker_failed",
      module: "core.memory",
      error: error instanceof Error ? error.name : "unknown",
    });
  }
  await recordRecallUsage(runtime, input, result.names);
  return result;
}
