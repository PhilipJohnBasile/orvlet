// Pure wire-message mapping and read-only permission routing for Cursor local runtime sessions
// (row 3109; specs/cursor-local-agent-row3109.md).
import type {
  ExternalAgentPermissionAnswer,
  ExternalAgentToolCallState,
  ExternalAgentTurnHandlers,
} from "@orvlet/contracts";
import {
  agentMessageChunkText,
  asRecord,
  contentBlockText,
  mergeToolCall,
  permissionOptionsOf,
  planEntries,
  selectPermissionOption,
  sessionNoticeOf,
} from "./acp-wire.js";
import { isCursorReadOnlyMode } from "@orvlet/shared/cursor-local";
import type { CursorOptionController } from "./cursor-options.js";
import { pickCursorReadOnlyModeValue } from "./cursor-options.js";
import type { CursorSubagentTracker } from "./cursor-subagent.js";
import type { JsonRpcPeer } from "./json-rpc-peer.js";

export interface CursorActivePrompt {
  readonly sessionId: string;
  readonly handlers: ExternalAgentTurnHandlers;
  readonly controller: AbortController;
}

export function mapCursorSessionUpdate(input: {
  update: Record<string, unknown>;
  title: string;
  toolCalls: Map<string, ExternalAgentToolCallState>;
  subagents: CursorSubagentTracker;
  handlers: ExternalAgentTurnHandlers;
}): void {
  const { update, title, toolCalls, subagents, handlers } = input;
  const emit = handlers.onUpdate.bind(handlers);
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
      const merged = mergeToolCall(toolCalls.get(String(update.toolCallId ?? "")), update);
      if (!merged) return;
      toolCalls.set(merged.id, merged);
      const children = subagents.extractFromToolCall(merged, update);
      if (children !== null) {
        for (const child of children) emit({ type: "child", child });
        return;
      }
      emit({ type: "tool_call", toolCall: merged });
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
      const directChildren = subagents.extractDirectUpdate(update);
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

export async function handleCursorPermissionRequest(input: {
  params: unknown;
  active: CursorActivePrompt | undefined;
  toolCalls: Map<string, ExternalAgentToolCallState>;
  subagents: CursorSubagentTracker;
  executionRole?: "text-only" | "read-only";
}): Promise<Record<string, unknown>> {
  const { params, active, toolCalls, subagents, executionRole } = input;
  const record = asRecord(params);
  if (!active || record.sessionId !== active.sessionId || active.controller.signal.aborted) {
    return { outcome: { outcome: "cancelled" } };
  }
  const merged = mergeToolCall(toolCalls.get(String(asRecord(record.toolCall).toolCallId)), record.toolCall);
  if (!merged) return { outcome: { outcome: "cancelled" } };
  toolCalls.set(merged.id, merged);
  const options = permissionOptionsOf(params);

  // Fail-closed read-only guard for read-only sessions and read-only task children.
  const denial = subagents.readOnlyDenialReason({
    params: record,
    toolCall: merged,
    ...(executionRole ? { executionRole } : {}),
  });
  if (denial) {
    active.handlers.onNotice(denial);
    const rejectOption = selectPermissionOption(options, "reject");
    return rejectOption
      ? { outcome: { outcome: "selected", optionId: rejectOption.optionId } }
      : { outcome: { outcome: "cancelled" } };
  }

  let answer: ExternalAgentPermissionAnswer;
  try {
    answer = await active.handlers.requestPermission(
      {
        toolCall: merged,
        hasAllowOnce: options.some((option) => option.kind === "allow_once"),
        hasAllowAlways: options.some((option) => option.kind === "allow_always"),
      },
      active.controller.signal,
    );
  } catch {
    answer = "cancelled";
  }
  if (answer === "cancelled" || active.controller.signal.aborted) {
    return { outcome: { outcome: "cancelled" } };
  }
  const selected = selectPermissionOption(options, answer);
  return selected
    ? { outcome: { outcome: "selected", optionId: selected.optionId } }
    : { outcome: { outcome: "cancelled" } };
}

export async function applyCursorStartupOptions(input: {
  title: string;
  readOnly: boolean;
  peer: JsonRpcPeer;
  sessionId: string;
  optionsController: CursorOptionController;
  selectedOptions?: Record<string, string>;
  notice(message: string): void;
}): Promise<void> {
  const { title, readOnly, peer, sessionId, optionsController, selectedOptions, notice } = input;
  const optionState = optionsController.optionState;
  if (readOnly) {
    const options = optionState.snapshot().options;
    const modeOption = options.find((opt) => opt.category === "mode");
    if (modeOption && !isCursorReadOnlyMode(modeOption.currentValue)) {
      const readOnlyMode = pickCursorReadOnlyModeValue(options);
      if (readOnlyMode) {
        try {
          await optionsController.setOption(peer, sessionId, readOnlyMode.optionId, readOnlyMode.value);
        } catch {
          notice(`${title} could not switch to ${readOnlyMode.value} mode; Orvlet still enforces read-only tool boundaries.`);
        }
      }
    }
  }
  if (!selectedOptions) return;
  const ordered = Object.entries(selectedOptions).toSorted(([a], [b]) => (a === "model" ? -1 : b === "model" ? 1 : a.localeCompare(b)));
  for (const [optionId, value] of ordered) {
    const offered = optionState.find(optionId);
    if (!offered) {
      notice(`${title} no longer offers the option ${optionId}; your earlier choice (${value}) was skipped.`);
      continue;
    }
    if (readOnly && offered.category === "mode" && !isCursorReadOnlyMode(value)) continue;
    if (offered.currentValue === value) continue;
    try {
      await optionsController.setOption(peer, sessionId, optionId, value);
    } catch {
      notice(`${title} no longer accepts ${offered.name} = ${value}; it keeps ${offered.currentValue}.`);
    }
  }
}
