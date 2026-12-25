// Explicit "Restart agent session" for the task's external agent (row 3109; specs/cursor-local-agent-row3109.md).
// Cleanly terminates the external agent child process, clears the stale native session ID while
// keeping Orvlet's transcript and saved options intact, starts a fresh agent session, and arms a
// bounded redacted handoff for the next turn.
import { SessionEventType, type TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { publishCurrentAi } from "./ai-runs.js";
import {
  attachExternalAgentCommandProjection,
  detachExternalAgentCommandProjection,
} from "./external-agent-commands.js";
import { persistExternalAgentBinding, publishExternalAgentBinding } from "./external-agent-turn.js";

export interface RestartExternalAgentResult {
  status: "restarted";
  sessionId?: string;
  message: string;
}

/** Terminates the bound external agent process and starts a fresh native session. */
export async function restartExternalAgent(
  this: AgentRuntimeInternal,
  options: { traceContext?: TraceContext } = {},
): Promise<RestartExternalAgentResult> {
  const traceContext = options.traceContext ?? this.rootTraceContext;
  const port = this.externalAgent;
  const sessionId = this.sessionId;
  const branch = this.branchGeneration;
  if (!port) {
    throw new Error("This task is carried out by Orvlet; there is no external agent session to restart.");
  }
  if (
    this.shuttingDown ||
    this.activeTurn ||
    this.activeTurnStartReservation ||
    this.activeForegroundExecution ||
    this.runtimeCommandDrainActive ||
    this.runtimeCommandQueue.hasPending() ||
    this.foregroundPromotionLease
  ) {
    throw new Error("Stop the running turn before restarting the agent session.");
  }
  if (!port.restartSession) {
    throw new Error(`${port.title} does not support restarting its agent session.`);
  }

  const bindingBefore = port.binding();
  const cwd = bindingBefore.worktree?.path ?? bindingBefore.cwd ?? this.workingDirectory;

  detachExternalAgentCommandProjection(this);
  const outcome = await port.restartSession(cwd);

  if (this.externalAgent !== port || this.sessionId !== sessionId || this.branchGeneration !== branch || this.shuttingDown) {
    throw new Error("The task changed while restarting the external agent session.");
  }

  // Fresh native session: carry a bounded redacted handoff of Orvlet's kept transcript on the next turn.
  this.externalAgentHandoffPending = this.sessionPersisted;
  this.externalAgentResumeCovered = undefined;
  this.externalAgentBindingGeneration += 1;
  const bindingGeneration = this.externalAgentBindingGeneration;

  if (this.sessionPersisted) {
    await persistExternalAgentBinding(this, port, undefined, { required: true });
  }
  await publishExternalAgentBinding(this, port, traceContext);
  attachExternalAgentCommandProjection(this, port, bindingGeneration);
  await publishCurrentAi(this, traceContext);

  const event = this.createEvent(SessionEventType.ContextReloaded, { summary: outcome.message }, traceContext);
  await this.appendEvent(event, traceContext);
  this.logger?.info("External agent session restarted", {
    event: "external_agent.session.restarted",
    agentId: port.agentId,
    hasFreshSessionId: Boolean(outcome.sessionId),
    module: "core.runtime",
  });
  return {
    status: "restarted",
    ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
    message: outcome.message,
  };
}
