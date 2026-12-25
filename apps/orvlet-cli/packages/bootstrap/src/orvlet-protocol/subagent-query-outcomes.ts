import {
  type BackgroundTaskInfo,
  type MessageWithParts,
  type SessionProjection,
  STREAM_RECOVERY_DISCARDED_ERROR_NAME,
} from "@orvlet/contracts";
import type { OrvletSessionEndedSubagent, OrvletSessionRunningSubagent } from "@orvlet/shared";
import type { SubagentCandidate } from "./subagent-query-contracts.js";
import { asRecord, stringField } from "./subagent-query-values.js";

const CANCELLATION_PATTERN = /abort|cancel|interrupt|stop/i;

export function lastChildOutcome(messages: readonly MessageWithParts[] | undefined): {
  endedAt?: number;
  status?: "success" | "failed" | "cancelled";
  summary?: string;
} {
  if (!messages || messages.length === 0) return {};
  const assistantMessages = messages.filter((message) => message.info.role === "assistant");
  const last = assistantMessages.at(-1);
  if (!last || last.info.role !== "assistant") return {};
  // Stream recovery discarded error indicates retry in progress rather than failure.
  if (last.info.error && last.info.error.name === STREAM_RECOVERY_DISCARDED_ERROR_NAME) {
    return {};
  }
  const text = last.parts
    .flatMap((part) => (part.type === "text" && part.ignored !== true ? [part.text.trim()] : []))
    .filter(Boolean)
    .join("\n\n");
  const errorName = last.info.error?.name;
  const errorData = asRecord(last.info.error?.data ?? {});
  const errorSummary = last.info.error
    ? (stringField(errorData, "message", "error", "detail") ?? errorName)
    : undefined;
  // Adapter errors share one generic name; the cancellation fact lives in the structured
  // data (code "model_request_cancelled", attribution reason, turn result), so pattern the
  // name together with those fields instead of the name alone.
  const errorAttribution = asRecord(errorData.attribution ?? {});
  const cancellationHaystack = [
    errorName,
    stringField(errorData, "code", "turnResult"),
    stringField(errorAttribution, "reason"),
  ]
    .filter(Boolean)
    .join(" ");
  const hasToolRound = last.parts.some((part) => part.type === "tool");
  return {
    ...(last.info.time.completed ? { endedAt: last.info.time.completed } : {}),
    ...(text || errorSummary ? { summary: text || errorSummary } : {}),
    ...(errorName
      ? { status: CANCELLATION_PATTERN.test(cancellationHaystack) ? "cancelled" : "failed" }
      : // Active tool execution rounds do not mark subagent session complete;
                // only non-tool final assistant messages provide successful completion.
                !hasToolRound && (last.info.time.completed || last.info.finish)
        ? { status: "success" }
        : {}),
  };
}

export function findBackgroundTask(
  projection: SessionProjection | undefined,
  candidate: SubagentCandidate,
): BackgroundTaskInfo | undefined {
  return projection?.backgroundTasks.find(
    (task) =>
      task.taskKind === "subagent" &&
      (task.childSessionId === candidate.childSessionId ||
        task.toolCallId === candidate.part.callID ||
        task.taskId === candidate.agentId),
  );
}

export function runningStatus(input: {
  background?: BackgroundTaskInfo;
  candidate: SubagentCandidate;
  childOutcome: ReturnType<typeof lastChildOutcome>;
  childProjection?: SessionProjection;
  parentProjection?: SessionProjection;
}): OrvletSessionRunningSubagent["status"] | undefined {
  if (input.background?.status === "running") {
    return input.background.blocked ? "blocked" : "running";
  }
  if (input.childProjection?.status === "waiting") return "waiting";
  if (input.childProjection?.status === "running") return "running";
  // async Agent The Father tool part in launch ACK immediately marked completed,
  // partial parent projection It may not be operated for a while background task. Only at this time
  // tool part sets child The wrong judgment ended, and in cold seed Time is empty V4 running and yeah.
  // child No final output yet spawn relation and not stop The time, background input itself
  // can be restored running The truth is that the real end is still background/child projection/outcome the priority.
  if (
    input.candidate.runInBackground &&
    input.background === undefined &&
    input.childProjection === undefined &&
    input.candidate.stoppedStatus === undefined &&
    input.childOutcome.status === undefined
  ) {
    return "running";
  }
  if (
    input.parentProjection?.activeToolCalls.some(
      (tool) =>
        tool.toolCallId === input.candidate.part.callID &&
        (tool.status === "pending" || tool.status === "running"),
    )
  ) {
    return "running";
  }
  return input.parentProjection &&
    (input.candidate.part.state.status === "pending" ||
      input.candidate.part.state.status === "running")
    ? "running"
    : undefined;
}

function terminalBackgroundStatus(
  task: BackgroundTaskInfo | undefined,
): OrvletSessionEndedSubagent["status"] | undefined {
  switch (task?.status) {
    case "completed":
      return "success";
    case "cancelled":
      return "cancelled";
    case "failed":
    case "timed_out":
    case "spawn_error":
      return "failed";
    case "lost":
      return "lost";
    default:
      return undefined;
  }
}

export function endedStatus(input: {
  background?: BackgroundTaskInfo;
  candidate: SubagentCandidate;
  childOutcome: ReturnType<typeof lastChildOutcome>;
  childProjection?: SessionProjection;
}): OrvletSessionEndedSubagent["status"] {
  const backgroundStatus = terminalBackgroundStatus(input.background);
  if (backgroundStatus) return backgroundStatus;
  if (input.childProjection?.status === "error") return "failed";
  if (input.childProjection?.status === "completed") return "success";
  if (input.candidate.part.state.status === "error") {
    return CANCELLATION_PATTERN.test(input.candidate.part.state.error) ? "cancelled" : "failed";
  }
  if (input.candidate.stoppedStatus) return input.candidate.stoppedStatus;
  const outputStatus = stringField(input.candidate.output ?? {}, "status");
  if (outputStatus === "cancelled" || outputStatus === "stopped") return "cancelled";
  if (outputStatus === "failed" || outputStatus === "error") return "failed";
  // A background launch ACK completes the parent tool part before the child runs, and the
  // persisted ACK is plain text, so a cold query (no live background task, no stopped event)
  // must not read that part completion as the child's success: the child's own persisted
  // outcome decides, and unknown stays "lost" rather than a fabricated success.
  if (outputStatus === "async_launched" || input.candidate.runInBackground) {
    return input.childOutcome.status ?? "lost";
  }
  if (input.candidate.part.state.status === "completed") return "success";
  return input.childOutcome.status ?? "lost";
}

export function startedAt(
  candidate: SubagentCandidate,
  background?: BackgroundTaskInfo,
): number | undefined {
  if (background?.startedAt) return background.startedAt.getTime();
  if (candidate.startedAt !== undefined) return candidate.startedAt;
  return "time" in candidate.part.state ? candidate.part.state.time.start : undefined;
}
