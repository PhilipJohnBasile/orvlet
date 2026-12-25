// Local compaction strategies (specs/model-context-compaction.md, "Compaction strategy"):
// "truncate" keeps the recent rounds that fit in half of the threshold, "clear" keeps only the
// latest round. Both replace the older rounds with a note written here instead of a model summary
// and otherwise go through the same boundary, persistence, reminders and timeline as summarizing.
// Whole rounds are removed, so every kept tool call keeps its result.

import { SEND_MESSAGE_TOOL_NAME } from "@orvlet/contracts";
import { taskBudgetFor } from "../../subagent/delegation.js";
import { setReadFileStateEntry } from "../../tool/read-file-state.js";
import {
  CompactTimelineStatus,
  CompactTrigger,
  SessionEventType,
  buildManualCompactBoundary,
  countContextPrefixMessages,
  createCompactBoundaryId,
  createMessageId,
  createPartId,
  modelMessageContentToText,
} from "../deps.js";
import type { CompactPhase, CompactReason, Model, SessionEvent, TraceContext } from "../deps.js";
import type { AutoCompactStrategy } from "@orvlet/shared";
import {
  buildCompactTaskStatusEntries,
  buildPostCompactRuntimeEntries,
  countCompactPreservedRuntimeMessages,
  estimateRuntimeEntryTokens,
  getRuntimeEntriesToSummarize,
  hasEnoughRuntimeEntriesToCompact,
  readApprovedPlanFileReferenceEntry,
  readFreshMemoryIndexReadFileStateEntry,
  replaceReadFileStateAfterCompact,
  restorePostCompactFiles,
  selectCompactEntries,
  throwIfTurnAborted,
} from "../helpers/index.js";
import { selectPersistedCompactTail } from "../helpers/compact-preservation.js";
import { holdsExternalContent } from "../helpers/memory-extraction-entries.js";
import type { CompactTimelineContext } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { markSkillReattachPending } from "../skill-reattach.js";
import { forgetMainRequestUsageAfterCompaction } from "./prompt-cache-facts.js";
import {
  legacySyntheticRuntimeMetadata,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import { persistCompactTimelineEvent } from "./compact-active-helpers.js";
import {
  filterTurnLocalRequestEntries,
  preserveCanonicalContextPrefix,
} from "./turn-output-token-continuation.js";

export type LocalCompactStrategy = Extract<AutoCompactStrategy, "truncate" | "clear">;

const NOTE_MAX_REQUESTS = 20;
const NOTE_REQUEST_MAX_CHARS = 200;
const NOTE_EARLIER_SUMMARY_MAX_CHARS = 4_000;
const CONTINUED_PREFIXES = [
  "Earlier turns in this conversation were compacted to free context space.",
  "This session is being continued from a previous conversation",
] as const;

export function compactStrategyReason(strategy: AutoCompactStrategy): string {
  return `strategy:${strategy}`;
}

function entryText(entry: RuntimeMessageEntry): string {
  return entry.kind === "attachment" ? entry.content : modelMessageContentToText(entry.message.content);
}

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The note that replaces the removed rounds; pure. */
export function buildLocalCompactionNote(
  removed: readonly RuntimeMessageEntry[],
  strategy: LocalCompactStrategy,
): string {
  const requests: string[] = [];
  let latestRequest: string | undefined;
  let earlierSummary: string | undefined;
  for (const entry of removed) {
    if (entry.kind === "attachment" || entry.message.role !== "user") continue;
    const text = entryText(entry).trim();
    if (!text) continue;
    if (CONTINUED_PREFIXES.some((prefix) => text.startsWith(prefix))) {
      earlierSummary = text.slice(0, NOTE_EARLIER_SUMMARY_MAX_CHARS);
      continue;
    }
    if (entry.metadata?.source !== undefined && entry.metadata.source !== "real_user") continue;
    requests.push(oneLine(text, NOTE_REQUEST_MAX_CHARS));
    latestRequest = text;
  }
  const shown = requests.slice(-NOTE_MAX_REQUESTS, -1);
  const lines = [
    `${CONTINUED_PREFIXES[0]} Older messages were removed without summarizing to fit the context window (${strategy === "clear" ? "only the current turn was kept" : "the most recent turns were kept"}; ${removed.length} messages removed).`,
    "",
    ...(latestRequest
      ? [
          "The user's most recent request in the removed part (full text; work on it may still be in progress):",
          latestRequest.slice(0, NOTE_EARLIER_SUMMARY_MAX_CHARS),
          "",
        ]
      : ["The removed part had no user requests of its own.", ""]),
    ...(shown.length > 0
      ? [
          `Earlier requests in the removed part${requests.length - 1 > shown.length ? ` (the last ${shown.length} of ${requests.length - 1})` : ""}:`,
          ...shown.map((request) => `- ${request}`),
          "",
        ]
      : []),
    "Tool results from that part are gone. Read files again or ask the user if you need something from it.",
  ];
  if (earlierSummary) {
    lines.push("", "The summary of the work before that part was:", earlierSummary);
  }
  return lines.join("\n");
}

/**
 * Chooses how many recent rounds to keep: truncate keeps what fits in half of the threshold's
 * conversation budget (after fixed system/tool overhead so the kept tail leaves headroom and does
 * not re-trigger compaction on the very next tool step).
 */
function selectLocalCompactEntries(input: {
  entries: readonly RuntimeMessageEntry[];
  fixedOverheadTokens: number;
  strategy: LocalCompactStrategy;
  threshold: number | undefined;
  useMidConversationSystem: boolean;
}) {
  const base = selectCompactEntries({ entries: input.entries, trigger: CompactTrigger.Auto });
  if (input.strategy === "clear" || input.threshold === undefined) return base;
  const budget = Math.floor(Math.max(0, input.threshold - input.fixedOverheadTokens) / 2);
  let chosen = base;
  for (let keep = base.groupsPreserved + 1; keep < base.totalGroups; keep += 1) {
    const candidate = selectCompactEntries({
      entries: input.entries,
      minimumGroupsToPreserve: keep,
      trigger: CompactTrigger.Auto,
    });
    if (candidate.groupsPreserved !== keep) break;
    if (!hasEnoughRuntimeEntriesToCompact(candidate.entriesForSummary)) break;
    const tokens = estimateRuntimeEntryTokens(candidate.preservedEntries, {
      useMidConversationSystem: input.useMidConversationSystem,
    });
    if (tokens > budget) break;
    chosen = candidate;
  }
  return chosen;
}

export async function compactActiveConversationLocally(
  this: AgentRuntimeInternal,
  turnTraceContext: TraceContext,
  events: SessionEvent[],
  options: {
    strategy: LocalCompactStrategy;
    abortSignal?: AbortSignal;
    autoCompactThreshold?: number;
    currentTokenCount?: number;
    compactReason: CompactReason;
    phase: CompactPhase;
    model: Model;
    activeEntries: readonly RuntimeMessageEntry[];
  },
): Promise<{ entries: readonly RuntimeMessageEntry[]; outcome: "compacted" | "skipped"; tokenCount: number }> {
  throwIfTurnAborted(options.abortSignal);
  const trigger = CompactTrigger.Auto;
  await this.runPreCompactHooks({
    compactTrigger: trigger,
    customInstructions: undefined,
    traceContext: turnTraceContext,
    ...(options.abortSignal ? { signal: options.abortSignal } : {}),
  });
  const activeEntries = [...options.activeEntries];
  const useMidConversationSystem =
    this.config.midConversationSystem?.mode === "force" ||
    options.model.properties.supportsMidConversationSystem === true;
  const preCompactTokenCount = estimateRuntimeEntryTokens(activeEntries, { useMidConversationSystem });
  const contextPrefixCount = countContextPrefixMessages(activeEntries);
  const contextPrefixTokens = estimateRuntimeEntryTokens(activeEntries.slice(0, contextPrefixCount), {
    useMidConversationSystem,
  });
  const nonMessageOverheadTokens =
    options.currentTokenCount !== undefined
      ? Math.max(0, options.currentTokenCount - preCompactTokenCount)
      : 0;
  const selection = selectLocalCompactEntries({
    entries: activeEntries,
    fixedOverheadTokens: contextPrefixTokens + nonMessageOverheadTokens,
    strategy: options.strategy,
    threshold: options.autoCompactThreshold,
    useMidConversationSystem,
  });
  const timeline: CompactTimelineContext = {
    operationId: `cmp_${crypto.randomUUID()}`,
    messageId: createMessageId(),
    partId: createPartId(),
    trigger,
    phase: options.phase,
    compactReason: options.compactReason,
    startedAt: Date.now(),
    preCompactTokenCount,
  };
  const reason = compactStrategyReason(options.strategy);
  if (!hasEnoughRuntimeEntriesToCompact(selection.entriesForSummary)) {
    await persistCompactTimelineEvent(
      this,
      SessionEventType.CompactCompleted,
      this.buildCompactTimelinePayload(timeline, {
        endedAt: Date.now(),
        reason,
        replace: true,
        status: CompactTimelineStatus.Skipped,
      }),
      turnTraceContext,
      events,
    );
    return { entries: activeEntries, outcome: "skipped", tokenCount: preCompactTokenCount };
  }
  await persistCompactTimelineEvent(
    this,
    SessionEventType.CompactStarted,
    this.buildCompactTimelinePayload(timeline, { reason, status: CompactTimelineStatus.Started }),
    turnTraceContext,
    events,
  );

  const removed = getRuntimeEntriesToSummarize(selection.entriesForSummary);
  const note = buildLocalCompactionNote(removed, options.strategy);
  const lastSummarizedMessageId = this.latestConversationMessageId;
  const summaryMessageId = createMessageId();
  const [planFileReferenceEntry, fileRestore, memoryIndexReadFileStateEntry] = await Promise.all([
    this.fileSystemPort
      ? readApprovedPlanFileReferenceEntry({
          abortSignal: options.abortSignal,
          fileSystemPort: this.fileSystemPort,
          sessionId: this.sessionId,
          traceContext: turnTraceContext,
          workspaceRoot: this.workspaceRoot,
        })
      : undefined,
    options.strategy === "truncate"
      ? restorePostCompactFiles(this, {
          abortSignal: options.abortSignal,
          contextWindow: options.model.properties.contextWindow,
          preservedEntries: selection.preservedEntries,
          traceContext: turnTraceContext,
        })
      : Promise.resolve({ entries: [], readFileStateEntries: [] }),
    readFreshMemoryIndexReadFileStateEntry(this, {
      abortSignal: options.abortSignal,
      traceContext: turnTraceContext,
    }),
  ]);
  throwIfTurnAborted(options.abortSignal);
  const continuationToolNames = this.getTools(options.model).map((tool) => tool.name);
  const taskStatusEntries = buildCompactTaskStatusEntries({
    branchGeneration: this.branchGeneration,
    canContinueAgent: continuationToolNames.includes(SEND_MESSAGE_TOOL_NAME),
    canReadOutputFile:
      continuationToolNames.includes("Read") || continuationToolNames.includes("Bash"),
    now: this.now(),
    tasks: Object.values(this.runtimeTaskRegistry.all()),
  });
  const postCompactReminderEntries = [
    ...fileRestore.entries,
    ...taskStatusEntries,
    ...(planFileReferenceEntry ? [planFileReferenceEntry] : []),
  ];
  const recordablePreservedEntries = filterTurnLocalRequestEntries(selection.preservedEntries);
  const preservation = this.sessionStore
    ? await selectPersistedCompactTail({
        sessionStore: this.sessionStore,
        sessionId: this.sessionId,
        groupsPreserved: selection.groupsPreserved,
        summaryMessageId,
      })
    : { keptMessageCount: countCompactPreservedRuntimeMessages(recordablePreservedEntries) };
  const postCompactEntries = buildPostCompactRuntimeEntries(
    activeEntries,
    { message: { role: "user", content: note }, metadata: legacySyntheticRuntimeMetadata() },
    { postCompactReminderEntries, preservedEntries: selection.preservedEntries },
  );
  const truePostCompactTokenCount = estimateRuntimeEntryTokens(postCompactEntries, {
    useMidConversationSystem,
  });
  const compactBoundary = buildManualCompactBoundary({
    boundaryId: createCompactBoundaryId(),
    autoCompactThreshold: options.autoCompactThreshold,
    compactReason: options.compactReason,
    lastSummarizedMessageId,
    phase: options.phase,
    postCompactTokenCount: truePostCompactTokenCount,
    preCompactTokenCount,
    summarizedMessageCount: removed.length,
    summaryMessageId,
    traceContext: turnTraceContext,
    trigger,
    ...(selection.groupsPreserved > 0 ? { keptMessageCount: preservation.keptMessageCount } : {}),
    preservedSegment: preservation.preservedSegment,
    truePostCompactTokenCount,
    willRetriggerNextTurn:
      options.autoCompactThreshold !== undefined
        ? truePostCompactTokenCount >= options.autoCompactThreshold
        : undefined,
  });
  await this.persistCompactSummary(summaryMessageId, note, note, compactBoundary, turnTraceContext, {
    // specs/model-context-compaction.md, "Summary provenance".
    derivedFromExternalContent: holdsExternalContent(activeEntries),
    model: options.model,
    operationId: timeline.operationId,
    postCompactReminderEntries,
  });
  const boundaryEvent = this.createEvent(SessionEventType.CompactBoundary, compactBoundary, turnTraceContext);
  await this.appendEvent(boundaryEvent, turnTraceContext);
  events.push(boundaryEvent);
  await persistCompactTimelineEvent(
    this,
    SessionEventType.CompactCompleted,
    this.buildCompactTimelinePayload(timeline, {
      boundaryId: compactBoundary.boundaryId,
      endedAt: Date.now(),
      postCompactTokenCount: truePostCompactTokenCount,
      reason,
      replace: true,
      status: CompactTimelineStatus.Completed,
      summaryMessageId,
      tailStartMessageId: lastSummarizedMessageId,
      truePostCompactTokenCount,
    }),
    turnTraceContext,
    events,
  );
  this.latestConversationMessageId = summaryMessageId;
  this.messageHistory.replaceMessages(
    preserveCanonicalContextPrefix(
      this.messageHistory.borrowReadOnlyRuntimeEntries(),
      filterTurnLocalRequestEntries(postCompactEntries),
    ),
  );
  replaceReadFileStateAfterCompact(this.readFileState, fileRestore.readFileStateEntries);
  if (memoryIndexReadFileStateEntry) {
    setReadFileStateEntry(this.readFileState, memoryIndexReadFileStateEntry, {
      replacePathEntries: true,
    });
  }
  // "clear" is a deliberate fresh start; truncation drops history the loaded skills may have come from.
  if (options.strategy !== "clear") markSkillReattachPending(this);
  // Clearing the task starts the subagent and web search counts again (specs/subagent-delegation-controls.md).
  if (options.strategy === "clear") taskBudgetFor(this).reset();
  // The entries live outside the transcript, so a compacted or cleared session re-sends the full
  // set once as `added` (specs/plugin-keyed-instructions.md).
  this.pluginInstructions.resetSent();
  forgetMainRequestUsageAfterCompaction(this);
  await this.runPostCompactHooks({
    compactTrigger: trigger,
    messagesAfter: postCompactEntries.length,
    traceContext: turnTraceContext,
  });
  return { entries: postCompactEntries, outcome: "compacted", tokenCount: truePostCompactTokenCount };
}

/** Records the "ask" notice as a skipped compaction marker, once per turn (specs/model-context-compaction.md). */
export async function recordAskCompactionNotice(
  runtime: AgentRuntimeInternal,
  turnTraceContext: TraceContext,
  events: SessionEvent[],
  input: { compactReason: CompactReason; phase: CompactPhase; tokenCount: number },
): Promise<void> {
  const turnKey = String(turnTraceContext.turnId ?? turnTraceContext.traceId);
  if (runtime.autoCompactAskNoticeTurnId === turnKey) return;
  runtime.autoCompactAskNoticeTurnId = turnKey;
  const timeline: CompactTimelineContext = {
    operationId: `cmp_${crypto.randomUUID()}`,
    messageId: createMessageId(),
    partId: createPartId(),
    trigger: CompactTrigger.Auto,
    phase: input.phase,
    compactReason: input.compactReason,
    startedAt: Date.now(),
    preCompactTokenCount: input.tokenCount,
  };
  await persistCompactTimelineEvent(
    runtime,
    SessionEventType.CompactCompleted,
    runtime.buildCompactTimelinePayload(timeline, {
      endedAt: Date.now(),
      reason: compactStrategyReason("ask"),
      replace: true,
      status: CompactTimelineStatus.Skipped,
    }),
    turnTraceContext,
    events,
  );
}
