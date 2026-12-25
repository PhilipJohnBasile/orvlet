// Feeds exact-destination provenance (specs/url-provenance-admission.md) from stored session events:
// the user's own turn input is user text, results of retrieval tools are web or local text,
// and assistant messages and tool inputs are model text. Other tools' results (commands, code,
// connectors) give no provenance, since they can reflect what the model put in.

import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import {
  PROVENANCE_TOOL_SOURCES,
  linkProvenanceParent,
  observeModelText,
  observeProvenanceText,
  observeToolScheduled,
  provenanceTextOf,
} from "../../tool/url-provenance.js";
import { observeSecretContext } from "../../tool/url-provenance-secrets.js";
import type { AgentRuntimeInternal } from "../internal.js";

const MAX_PENDING = 2_000;
const scheduledTools = new WeakMap<AgentRuntimeInternal, Map<string, string>>();

export function observeUrlProvenanceEvent(runtime: AgentRuntimeInternal, event: SessionEvent): void {
  const sessionId = String(runtime.sessionId);
  const parent = runtime.config.parentSessionId === undefined ? undefined : String(runtime.config.parentSessionId);
  if (parent) linkProvenanceParent(sessionId, parent);
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  switch (event.type) {
    case SessionEventType.TurnStarted: {
      const text = payload.input;
      if (typeof text !== "string") return;
      // Any input that enters the context can hold a secret (the user's own paste, a subagent result).
      observeSecretContext(sessionId, text);
      // Only a user's own input is user text. A child task's input is written by its parent's
      // model; synthetic input (background and subagent results, workflow launches, engine-added
      // or model-only text) can carry model-written text: all of these are model text.
      const synthetic =
        parent !== undefined ||
        payload.inputVisibility === "model-only" ||
        payload.inputSource !== undefined ||
        payload.originMeta !== undefined ||
        payload.backgroundSource !== undefined;
      if (synthetic) observeModelText(sessionId, text);
      else observeProvenanceText(sessionId, text, "user");
      return;
    }
    case SessionEventType.SessionResumed:
      // Provenance lives only in this process's memory: tools that ran in this task before a restart
      // or resume (a command that wrote an assembled address into a file) are unknown here, so local
      // results give no address provenance in a resumed task (fail closed).
      observeToolScheduled(sessionId, undefined);
      return;
    case SessionEventType.AssistantMessage:
      if (typeof payload.content === "string") observeModelText(sessionId, payload.content);
      return;
    case SessionEventType.ToolCallScheduled: {
      const toolCallId = typeof payload.toolCallId === "string" ? payload.toolCallId : undefined;
      const toolName = typeof payload.toolName === "string" ? payload.toolName : undefined;
      observeModelText(sessionId, provenanceTextOf(payload.input));
      // A tool that could write files ends local address provenance in this lineage.
      observeToolScheduled(sessionId, toolName);
      if (!toolCallId || !toolName) return;
      let calls = scheduledTools.get(runtime);
      if (!calls) {
        calls = new Map();
        scheduledTools.set(runtime, calls);
      }
      if (calls.size >= MAX_PENDING) calls.delete(calls.keys().next().value as string);
      calls.set(toolCallId, toolName);
      return;
    }
    case SessionEventType.ToolCallResult:
    case SessionEventType.ToolCallError: {
      const toolCallId = typeof payload.toolCallId === "string" ? payload.toolCallId : undefined;
      if (!toolCallId) return;
      const calls = scheduledTools.get(runtime);
      const toolName = calls?.get(toolCallId);
      calls?.delete(toolCallId);
      // Every tool's result enters the context (a command printing an environment, a connector's
      // answer), so every result is checked for a secret, whatever its provenance source.
      observeSecretContext(sessionId, provenanceTextOf(payload.result ?? payload.error));
      const source = toolName ? PROVENANCE_TOOL_SOURCES[toolName] : undefined;
      if (!source) return;
      const result = payload.result as { content?: unknown } | undefined;
      const error = payload.error as { message?: unknown } | undefined;
      const text = typeof result?.content === "string" ? result.content : typeof error?.message === "string" ? error.message : "";
      observeProvenanceText(sessionId, text, source);
      return;
    }
    default:
      return;
  }
}

const MAX_RESUMED_SCAN = 8_000_000;

/** Checks a resumed task's restored history for a secret (bounded; the newest messages first). */
export function observeResumedSecretContext(runtime: AgentRuntimeInternal, messages: readonly unknown[]): void {
  const sessionId = String(runtime.sessionId);
  const parent = runtime.config.parentSessionId === undefined ? undefined : String(runtime.config.parentSessionId);
  if (parent) linkProvenanceParent(sessionId, parent);
  let scanned = 0;
  for (let index = messages.length - 1; index >= 0 && scanned < MAX_RESUMED_SCAN; index -= 1) {
    const text = provenanceTextOf(messages[index]);
    scanned += text.length;
    observeSecretContext(sessionId, text);
  }
}
