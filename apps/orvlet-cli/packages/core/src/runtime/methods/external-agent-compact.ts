// Context compaction for the task's external agent (specs/external-agents.md, "Context compaction").
// The agent owns its own context, so Orvlet only asks: the request goes over the task's live ACP
// session and the answer is shown as the same local notice row `/reload` uses. Nothing is compacted
// in Orvlet's own history, and an agent that does not implement the extension is told so plainly.
import { SessionEventType, type TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { persistExternalAgentBinding, publishExternalAgentBinding } from "./external-agent-turn.js";

export interface CompactExternalAgentResult {
  status: "compacted" | "unsupported";
  message: string;
}

/** Asks the bound external agent to compact its context. Throws when this is an Orvlet task. */
export async function compactExternalAgent(
  this: AgentRuntimeInternal,
  options: { traceContext?: TraceContext } = {},
): Promise<CompactExternalAgentResult> {
  const traceContext = options.traceContext ?? this.rootTraceContext;
  if (this.activeTurn) throw new Error("Stop the running turn before compacting the agent's context.");
  const port = this.externalAgent;
  if (!port) {
    throw new Error("This task is carried out by Orvlet; use /compact to summarize the conversation.");
  }
  const result = port.compactContext
    ? await port.compactContext()
    : { supported: false, message: `${port.title} does not support context compaction over ACP.` };
  const promptAt = port.binding().lastPromptAt;
  if (
    result.supported &&
    promptAt !== undefined &&
    port.markCompactionHandledForPrompt?.(promptAt)
  ) {
    await persistExternalAgentBinding(this, port, undefined, { required: true });
    await publishExternalAgentBinding(this, port, traceContext);
  }
  const status = result.supported ? ("compacted" as const) : ("unsupported" as const);
  const event = this.createEvent(SessionEventType.ContextReloaded, { summary: result.message }, traceContext);
  await this.appendEvent(event, traceContext);
  return { status, message: result.message };
}

/** Persists the user's Keep choice for the prompt shown by the current task projection. */
export async function dismissExternalAgentCompaction(
  this: AgentRuntimeInternal,
  options: { lastPromptAt: number; traceContext?: TraceContext },
): Promise<void> {
  const traceContext = options.traceContext ?? this.rootTraceContext;
  if (this.activeTurn) throw new Error("Wait for the running turn to finish before choosing Keep.");
  const port = this.externalAgent;
  if (!port) throw new Error("This task is not using an external agent.");
  const binding = port.binding();
  if (binding.lastPromptAt !== options.lastPromptAt) {
    throw new Error("This prompt has changed. Reopen the task before choosing Keep.");
  }
  if (!port.markCompactionHandledForPrompt?.(options.lastPromptAt)) {
    throw new Error("This external agent cannot persist the Keep choice.");
  }
  await persistExternalAgentBinding(this, port, undefined, { required: true });
  await publishExternalAgentBinding(this, port, traceContext);
}
