import {
  createSessionId,
  SessionEventType,
  selectActiveConversationBranch,
  type MessageWithParts,
  type SessionEvent,
  type SessionInfo,
  type ToolPart,
} from "@orvlet/contracts";
import type { SubagentCandidate, SubagentEventRelation } from "./subagent-query-contracts.js";
import {
  asRecord,
  nonEmptyString,
  stringField,
  parseJsonObject,
  agentIdFromLaunchAcknowledgement,
  contentBlocksToText,
} from "./subagent-query-values.js";

const SUBAGENT_TOOL_NAMES = new Set(["Agent", "Task", "subagent"]);

function subagentEventRelations(
  events: readonly SessionEvent[] | undefined,
  keyBy: "parentToolCallId" | "agentId" = "parentToolCallId",
): ReadonlyMap<string, SubagentEventRelation> {
  const relations = new Map<string, SubagentEventRelation>();
  for (const event of events ?? []) {
    if (
      event.type !== SessionEventType.SubagentSpawned &&
      event.type !== SessionEventType.SubagentStopped
    ) {
      continue;
    }
    const payload = asRecord(event.payload);
    // Team workers (TeamDispatch) share one parent tool call, so they are keyed by agent id.
    const parentToolCallId = stringField(payload, keyBy);
    if (!parentToolCallId) continue;
    const current = relations.get(parentToolCallId) ?? {};
    if (event.type === SessionEventType.SubagentSpawned) {
      relations.set(parentToolCallId, {
        ...current,
        agentId: stringField(payload, "agentId") ?? current.agentId,
        childSessionId: stringField(payload, "childSessionId") ?? current.childSessionId,
        description: stringField(payload, "description", "prompt") ?? current.description,
        startedAt: event.timestamp.getTime(),
        subagentType: stringField(payload, "agentType") ?? current.subagentType,
      });
      continue;
    }
    const status = stringField(payload, "status");
    relations.set(parentToolCallId, {
      ...current,
      agentId: stringField(payload, "agentId") ?? current.agentId,
      childSessionId: stringField(payload, "childSessionId") ?? current.childSessionId,
      stoppedAt: event.timestamp.getTime(),
      stoppedStatus:
        status === "cancelled" || status === "stopped"
          ? "cancelled"
          : status === "failed" || status === "error"
            ? "failed"
            : "success",
      summary:
        stringField(payload, "summaryText", "result", "error", "description") ?? current.summary,
    });
  }
  return relations;
}

function activeBranchMessages(
  session: SessionInfo,
  messages: readonly MessageWithParts[],
): MessageWithParts[] {
  return selectActiveConversationBranch(messages, {
    branchCutAfterMessageId: session.revert?.branchCutAfterMessageID,
    rewindCreatedMessageId: session.revert?.createdMessageID,
    rewindKeptMessageIds: session.revert?.keptMessageIDs,
    rewindTargetMessageId: session.revert?.targetMessageID,
  });
}

function candidateFromToolPart(
  part: ToolPart,
  relation?: SubagentEventRelation,
): SubagentCandidate | null {
  if (!SUBAGENT_TOOL_NAMES.has(part.tool)) return null;
  const completedOutput =
    part.state.status === "completed" ? nonEmptyString(part.state.output) : undefined;
  const output = parseJsonObject(completedOutput);
  const input = asRecord(part.state.input);
  const stateMetadata = "metadata" in part.state ? asRecord(part.state.metadata) : {};
  const metadata = { ...asRecord(part.metadata), ...stateMetadata };
  const agentId =
    stringField(output ?? {}, "agentId") ??
    // The background agent's persistent launch ACK is plain text; a cold query does not carry it.
    // A temporary spawn event cannot recover childSessionId, causing the actually running agent to be skipped entirely.
    // The standard ACK carries its own agentId; the stable field is restored, and the runtime session id matches the rules.
    agentIdFromLaunchAcknowledgement(completedOutput) ??
    stringField(metadata, "agentId") ??
    relation?.agentId;
  const childSessionId =
    stringField(output ?? {}, "childSessionId") ??
    stringField(metadata, "childSessionId") ??
    relation?.childSessionId ??
    (agentId ? createSessionId(`subagent_${agentId}`) : undefined);
  if (!childSessionId) return null;
  const title =
    stringField(output ?? {}, "description") ??
    stringField(input, "description") ??
    stringField(metadata, "description") ??
    relation?.description ??
    stringField(input, "prompt") ??
    "Subagent";
  return {
    childSessionId,
    runInBackground: input.run_in_background === true,
    part,
    output,
    agentId: agentId ?? part.callID,
    subagentType:
      stringField(output ?? {}, "agentType") ??
      stringField(metadata, "agentType") ??
      relation?.subagentType ??
      stringField(input, "subagent_type", "agent", "agentType") ??
      "subagent",
    title,
    summary:
      contentBlocksToText(output?.content) ??
      stringField(output ?? {}, "result", "summary") ??
      (part.state.status === "error" ? nonEmptyString(part.state.error) : undefined) ??
      relation?.summary,
    ...(relation?.startedAt !== undefined ? { startedAt: relation.startedAt } : {}),
    ...(relation?.stoppedAt !== undefined ? { stoppedAt: relation.stoppedAt } : {}),
    ...(relation?.stoppedStatus ? { stoppedStatus: relation.stoppedStatus } : {}),
  };
}

const TEAM_DISPATCH_TOOL_NAME = "TeamDispatch";

/**
 * Workers a TeamDispatch call started (specs/agent-teams.md, "Dispatch"): one candidate per entry
 * of the call's `dispatched` output, with the relation of its own agent id.
 */
function teamDispatchCandidates(
  part: ToolPart,
  relationsByAgent: ReadonlyMap<string, SubagentEventRelation>,
): SubagentCandidate[] {
  if (part.tool !== TEAM_DISPATCH_TOOL_NAME || part.state.status !== "completed") return [];
  // The model content is a JSON header line followed by the untrusted card titles.
  const text = nonEmptyString(part.state.output);
  const output = parseJsonObject(text) ?? parseJsonObject(text?.split("\n", 1)[0]);
  const dispatched = Array.isArray(output?.dispatched) ? output.dispatched : [];
  const input = asRecord(part.state.input);
  const candidates: SubagentCandidate[] = [];
  for (const entry of dispatched) {
    const record = asRecord(entry);
    const agentId = stringField(record, "agent_id");
    if (!agentId) continue;
    const relation = relationsByAgent.get(agentId);
    const worker = stringField(record, "worker");
    candidates.push({
      agentId,
      childSessionId: relation?.childSessionId ?? createSessionId(`subagent_${agentId}`),
      runInBackground: true,
      output: { status: "async_launched", agentId },
      part,
      subagentType: relation?.subagentType ?? stringField(input, "subagent_type") ?? "general-purpose",
      // The worker name, not the latest spawn description (a revive carries the message summary).
      title: worker ? `Team worker ${worker}` : (relation?.description ?? "Team worker"),
      ...(relation?.summary ? { summary: relation.summary } : {}),
      ...(relation?.startedAt !== undefined ? { startedAt: relation.startedAt } : {}),
      ...(relation?.stoppedAt !== undefined ? { stoppedAt: relation.stoppedAt } : {}),
      ...(relation?.stoppedStatus ? { stoppedStatus: relation.stoppedStatus } : {}),
    });
  }
  return candidates;
}

export function collectCandidates(
  session: SessionInfo,
  messages: readonly MessageWithParts[],
  parentEvents?: readonly SessionEvent[],
): SubagentCandidate[] {
  const candidates = new Map<string, SubagentCandidate>();
  const relations = subagentEventRelations(parentEvents);
  const relationsByAgent = subagentEventRelations(parentEvents, "agentId");
  for (const message of activeBranchMessages(session, messages)) {
    for (const part of message.parts) {
      if (part.type !== "tool") continue;
      for (const worker of teamDispatchCandidates(part, relationsByAgent)) {
        candidates.set(worker.childSessionId, worker);
      }
      const candidate = candidateFromToolPart(part, relations.get(part.callID));
      if (candidate) candidates.set(candidate.childSessionId, candidate);
    }
  }
  return [...candidates.values()];
}
