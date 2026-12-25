// Pure functions from SessionEvent payload → ConversationRow structure.
// Row inclusion principle: every row produced here must be renderable without depending on other rows.
import { isPrivateShellCommandText } from "@orvlet/shared";
import type {
  CompactTimelineStatus,
  CompactTrigger,
  GoalStatus,
  SyntheticUserMessageSource,
  ToolResultPayload,
  TurnResultType,
  TurnStartedPayload,
} from "@orvlet/contracts";
import type {
  GoalState,
  TimelineMarkerPayload,
  ToolOutput,
  TurnHeaderRow,
  UserInputRow,
} from "@orvlet/shared/orvlet-protocol-v4";
import { PROTOCOL_V4_LIMITS } from "@orvlet/shared/orvlet-protocol-v4";

interface RowBaseInput {
  rowId: number;
  turnId: string;
  createdAt: number;
  createdAtSeq: number;
}

// inputSource → turnHeader.origin.
function mapTurnHeaderOrigin(
  source: SyntheticUserMessageSource | undefined,
): TurnHeaderRow["origin"] {
  switch (source) {
    case "background_task":
      return "backgroundResult";
    case "goal-continuation":
      return "goalContinuation";
    case "rewind":
      return "editRerun";
    default:
      return "userInput";
  }
}

// inputSource → userInput.origin.
function mapUserInputOrigin(
  source: SyntheticUserMessageSource | undefined,
): UserInputRow["origin"] {
  switch (source) {
    case "background_task":
      return "backgroundResult";
    case "goal-continuation":
      return "goalContinuation";
    case "subagent":
    case "subagent_message":
      return "mailbox";
    case "fork":
    case "plugin_reference":
    case "composer_context":
    case "rewind":
    case "todo_reminder":
    case "interruption_resume":
      return "synthetic";
    default:
      return "realUser";
  }
}

export function buildTurnHeaderRow(base: RowBaseInput, payload: TurnStartedPayload): TurnHeaderRow {
  return {
    ...base,
    kind: "turnHeader",
    origin: mapTurnHeaderOrigin(payload.inputSource),
    executionKind: payload.executionKind ?? "agent",
    ...(payload.originMeta ? { originMeta: payload.originMeta } : {}),
    ...(payload.ai ? { ai: payload.ai } : {}),
    state: "running",
    startedAt: base.createdAt,
  };
}

export function buildUserInputRow(base: RowBaseInput, payload: TurnStartedPayload): UserInputRow {
  // Additional rendering: TurnStarted carrying display information → row.attachments.
  // ref is a local route (local route)/artifact URI); references within the row sequence are unstable,
  // Shows only fileName/mime/bytes; ref content is unreliable (attachment/get query is a follow-up).
  const attachments =
    payload.intent?.attachmentRefs ??
    payload.attachments?.map((meta, index) => ({
      ref: meta.ref ?? `turn-attachment/${base.rowId}/${index}`,
      fileName: meta.fileName,
      mime: meta.mime,
      bytes: meta.bytes,
    }));
  const sourceCommandId = payload.intent?.sourceCommandId ?? payload.inputId;
  const rootSourceCommandId = payload.intent?.provenance?.sourceCommandId ?? sourceCommandId;
  return {
    ...base,
    kind: "userInput",
    text: payload.input,
    origin: mapUserInputOrigin(payload.inputSource),
    ...(sourceCommandId ? { sourceCommandId } : {}),
    ...(rootSourceCommandId ? { rootSourceCommandId } : {}),
    ...(payload.intent?.clientId ? { clientId: payload.intent.clientId } : {}),
    ...(payload.epilogueStart === undefined ? {} : { epilogueStart: payload.epilogueStart }),
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
    ...(isPrivateShellCommandText(payload.input, attachments?.length ?? 0) ? { privateShell: true as const } : {}),
  };
}

export function mapTurnResultToHeaderState(
  resultType: TurnResultType,
): Exclude<TurnHeaderRow["state"], "running"> {
  switch (resultType) {
    case "success":
      return "completedSuccess";
    case "cancelled":
      return "completedInterrupted";
    default:
      return "failed";
  }
}

// CompactTimelineStatus → compact marker.status.
// Speech of display: retrying is still in operation; skipped = There is nothing happening ( noop); interrupted = being stop (cancelled).
export function mapCompactMarkerStatus(
  status: CompactTimelineStatus,
): Extract<TimelineMarkerPayload, { type: "compact" }>["status"] {
  switch (status) {
    case "started":
    case "retrying":
      return "running";
    case "completed":
      return "success";
    case "skipped":
      return "noop";
    case "interrupted":
      return "cancelled";
    default:
      return "failed";
  }
}

// Strategy carried in the compaction timeline's reason as `strategy:<value>` (specs/model-context-compaction.md).
const COMPACT_MARKER_STRATEGY_PREFIX = "strategy:";
const COMPACT_MARKER_STRATEGIES = ["summarize", "clear-tool-results", "truncate", "clear", "ask"] as const;
export function compactMarkerStrategy(
  reason: string | undefined,
): Extract<TimelineMarkerPayload, { type: "compact" }>["strategy"] {
  if (!reason?.startsWith(COMPACT_MARKER_STRATEGY_PREFIX)) return undefined;
  const value = reason.slice(COMPACT_MARKER_STRATEGY_PREFIX.length);
  return (COMPACT_MARKER_STRATEGIES as readonly string[]).includes(value)
    ? (value as (typeof COMPACT_MARKER_STRATEGIES)[number])
    : undefined;
}

// Maps compact triggers to 'auto' origin unless explicitly manual.
export function mapCompactMarkerOrigin(
  trigger: CompactTrigger,
): Extract<TimelineMarkerPayload, { type: "compact" }>["origin"] {
  return trigger === "manual" ? "manual" : "auto";
}

// previous GoalStatus → v4 GoalState.status.
// budget_limited Return to paused: The budget is exhausted and stop Waiting for the user resume;
// complete Return to verified: There is no old dictionary verifying/notSatisfied The final value is equal.
export function mapGoalStatus(status: GoalStatus): GoalState["status"] {
  switch (status) {
    case "active":
      return "active";
    case "complete":
      return "verified";
    default:
      return "paused";
  }
}

// End of the full unification: head+tail each 32K, Beyond the part truncated.ref Take according to demand.
// The stage ref first use toolCallId The position ( artifact Access is the transfer period).
export function buildToolOutput(result: ToolResultPayload, toolCallId: string): ToolOutput {
  const text = result.content;
  // The model can see the text only retains the image, if V4 output Not independently carrying display,
  // real-time projections and cold recovery would lose structured displays. Node REPL images go through the ToolCallRow.display channel.
  const display = result.display?.kind === "node_repl_images" ? undefined : result.display;
  const headBytes = PROTOCOL_V4_LIMITS.toolOutputFinalHeadBytes;
  const tailBytes = PROTOCOL_V4_LIMITS.toolOutputFinalTailBytes;
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= headBytes + tailBytes) {
    return { text, ...(display ? { display } : {}) };
  }
  const buffer = Buffer.from(text, "utf8");
  const head = buffer.subarray(0, headBytes).toString("utf8");
  const tail = buffer.subarray(buffer.length - tailBytes).toString("utf8");
  return {
    text: `${head}\n…\n${tail}`,
    ...(display ? { display } : {}),
    truncated: { totalBytes, ref: `tool-output/${toolCallId}` },
  };
}
