// Maps one ACP `session/update` of a running prompt to the shared timeline updates
// (specs/external-agents.md, "Updates -> timeline" and "Provider-reported child tasks (row 3103)").
import type {
  ExternalAgentChildState,
  ExternalAgentToolCallState,
  ExternalAgentTurnHandlers,
} from "@orvlet/contracts";
import type { AcpSubagentRecord } from "@orvlet/shared/dec2026-acp-v135";
import {
  acpV135SubagentToChildState,
  extractDirectAcpChildUpdates,
  extractToolCallChildUpdates,
} from "./acp-subagent.js";
import {
  agentMessageChunkText,
  asRecord,
  contentBlockText,
  mergeToolCall,
  planEntries,
  sessionNoticeOf,
} from "./acp-wire.js";
import { extractAcpGoalUpdate } from "./antigravity-acp-helpers.js";
import { attachExternalAgentMcpAppMeta } from "./mcpAppsForwarding.js";

const childStatesByToolCallMap = new WeakMap<
  ExternalAgentTurnHandlers,
  Map<string, ExternalAgentChildState>
>();
const seenGoalsByHandlers = new WeakMap<ExternalAgentTurnHandlers, Set<string>>();

function childStateMapFor(
  handlers: ExternalAgentTurnHandlers,
): Map<string, ExternalAgentChildState> {
  let known = childStatesByToolCallMap.get(handlers);
  if (!known) {
    known = new Map<string, ExternalAgentChildState>();
    childStatesByToolCallMap.set(handlers, known);
  }
  return known;
}

function seenGoalSetFor(handlers: ExternalAgentTurnHandlers): Set<string> {
  let known = seenGoalsByHandlers.get(handlers);
  if (!known) {
    known = new Set<string>();
    seenGoalsByHandlers.set(handlers, known);
  }
  return known;
}

export function mapAcpV135SubagentUpdate(
  record: AcpSubagentRecord,
  handlers: ExternalAgentTurnHandlers,
  explicitResult?: string,
): void {
  const knownChildren = childStateMapFor(handlers);
  const owner = [...knownChildren.values()].find(
    (child) => child.rawChildId === record.subagentId || child.nativeSessionId === record.subagentId,
  );
  const merged = acpV135SubagentToChildState(record, owner, explicitResult);
  knownChildren.set(merged.id, merged);
  handlers.onUpdate({ type: "child", child: merged });
}

export function mapSessionUpdate(
  update: Record<string, unknown>,
  toolCalls: Map<string, ExternalAgentToolCallState>,
  handlers: ExternalAgentTurnHandlers,
  title: string,
  agentId?: string,
  sessionId?: string,
): void {
  const emit = handlers.onUpdate.bind(handlers);
  const knownChildren = childStateMapFor(handlers);
  switch (update.sessionUpdate) {
    case "agent_message_chunk": {
      const text = agentMessageChunkText(update.content);
      if (text) emit({ type: "text", text });
      return;
    }
    case "agent_thought_chunk": {
      const text = contentBlockText(update.content);
      if (text) emit({ type: "reasoning", text });
      return;
    }
    case "tool_call":
    case "tool_call_update": {
      const rawMerged = mergeToolCall(toolCalls.get(String(update.toolCallId ?? "")), update);
      if (!rawMerged) return;
      const merged = attachExternalAgentMcpAppMeta(rawMerged, update);
      toolCalls.set(merged.id, merged);
      const children = extractToolCallChildUpdates(merged, update, knownChildren);
      if (children !== null) {
        for (const child of children) emit({ type: "child", child });
        return;
      }
      emit({ type: "tool_call", toolCall: merged });
      if (
        agentId === "antigravity" &&
        merged.status === "completed" &&
        [merged.rawKind, merged.title].some((name) => name?.toLowerCase().replaceAll(" ", "_") === "update_steps")
      ) {
        const steps = asRecord(merged.rawInput).steps;
        if (Array.isArray(steps) && steps.length <= 256) {
          const entries = planEntries(steps.map((step) => {
            const { content, title, status, priority } = asRecord(step);
            if (status !== "pending" && status !== "in_progress" && status !== "completed") return null;
            return { content: content ?? title, status, priority };
          }));
          if (entries.length === steps.length) {
            emit({ type: "plan", entries });
          }
        }
      }
      return;
    }
    case "plan": {
      emit({ type: "plan", entries: planEntries(update.entries) });
      return;
    }
    case "usage_update": {
      const used = update.used;
      const size = update.size;
      if (typeof used === "number" && typeof size === "number" && size > 0) emit({ type: "usage", used, size });
      return;
    }
    default: {
      const goal = extractAcpGoalUpdate(update, seenGoalSetFor(handlers));
      if (goal) {
        emit({ type: "goal", goal });
        return;
      }
      const directChildren = extractDirectAcpChildUpdates(update, knownChildren, sessionId);
      if (directChildren.length > 0) {
        for (const child of directChildren) emit({ type: "child", child });
        return;
      }
      const notice = sessionNoticeOf(update);
      if (notice) {
        if (handlers.onAgentNotice) handlers.onAgentNotice(notice);
        else handlers.onNotice(`${title}: ${notice.text}`);
      }
    }
  }
}
