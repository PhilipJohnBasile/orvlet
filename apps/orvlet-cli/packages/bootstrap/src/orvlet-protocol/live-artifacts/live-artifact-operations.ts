import { randomUUID } from "node:crypto";
import {
  orvletLiveArtifactCallResultParamsSchema,
  orvletLiveArtifactCallToolParamsSchema,
  type OrvletLiveArtifactCallResult,
  type OrvletLiveArtifactCallStarted,
  type OrvletLiveArtifactToolResult,
} from "@orvlet/shared";
import {
  parseParams,
  requireSession,
  type OrvletProtocolAgentServerContext,
} from "../server-types.js";

/** Live artifact host → CLI operations (specs/live-artifacts.md). */

const MAX_TRACKED_CALLS = 64;
const CALL_RESULT_TTL_MS = 20 * 60_000;

interface TrackedCall {
  sessionId: string;
  startedAt: number;
  result?: OrvletLiveArtifactToolResult;
}

/**
 * Page tool calls in flight. A call waits for the user's approval, so it never holds a protocol
 * request open: `callTool` starts it and answers with an id, `callResult` reports it.
 */
const trackedCalls = new Map<string, TrackedCall>();

function pruneTrackedCalls(now: number) {
  for (const [callId, call] of trackedCalls) {
    if (now - call.startedAt > CALL_RESULT_TTL_MS) trackedCalls.delete(callId);
  }
  while (trackedCalls.size >= MAX_TRACKED_CALLS) {
    const oldest = trackedCalls.keys().next().value;
    if (oldest === undefined) break;
    trackedCalls.delete(oldest);
  }
}

export function callLiveArtifactTool(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): OrvletLiveArtifactCallStarted {
  const params = parseParams(orvletLiveArtifactCallToolParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId, { operation: "liveArtifact.callTool" });
  const now = Date.now();
  pruneTrackedCalls(now);
  const callId = `artifact_${randomUUID()}`;
  const tracked: TrackedCall = { sessionId: params.sessionId, startedAt: now };
  trackedCalls.set(callId, tracked);
  // The executor asks for approval in the task; the call ends when the user answers.
  void record.app.runtime
    .executeLiveArtifactToolCall({
      toolName: params.toolName,
      arguments: params.arguments,
      artifactTitle: params.artifactTitle,
      allowedByArtifactRule: params.allowedByArtifactRule,
      toolCallId: callId,
    })
    .then(
      (result) => {
        tracked.result = { content: result.content.slice(0, 1), ...(result.isError ? { isError: true } : {}) };
      },
      (error: unknown) => {
        tracked.result = {
          content: [{ type: "text", text: error instanceof Error ? error.message : "The tool call failed" }],
          isError: true,
        };
      },
    );
  return { callId };
}

export function readLiveArtifactCallResult(
  _context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): OrvletLiveArtifactCallResult {
  const params = parseParams(orvletLiveArtifactCallResultParamsSchema, rawParams);
  const tracked = trackedCalls.get(params.callId);
  if (!tracked || tracked.sessionId !== params.sessionId) return { status: "unknown" };
  if (!tracked.result) return { status: "pending" };
  trackedCalls.delete(params.callId);
  return { status: "done", result: tracked.result };
}
