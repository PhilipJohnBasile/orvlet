// Rolling back an external agent's task (specs/external-agents.md, "Fork and rewind", row 3102). Orvlet removes the later turns from
// the task; the agent's own session still remembers them. An agent that has its own rollback method uses it; for ACP, which has none,
// the agent starts a fresh session on the next turn and the timeline says it no longer remembers earlier turns.
import type { ExternalAgentRollbackTarget } from "@orvlet/contracts";
import { SessionEventType, type TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { persistExternalAgentBinding, publishExternalAgentBinding } from "./external-agent-turn.js";

/** After a conversation rewind: the task's external agent rewinds natively or starts a fresh session, and the timeline says so. No-op for an Orvlet task. */
export async function rollbackExternalAgentAfterRewind(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
  target?: ExternalAgentRollbackTarget,
): Promise<string | undefined> {
  const port = this.externalAgent;
  if (!port?.rollbackSession) return undefined;
  const branch = await port.rollbackSession(target);
  // The fresh session knows nothing of the kept turns: the next prompt carries them as a handoff (as when switching agents).
  if (!branch.native) this.externalAgentHandoffPending = this.sessionPersisted;
  await persistExternalAgentBinding(this, port, undefined, { required: true });
  await publishExternalAgentBinding(this, port, traceContext);
  const event = this.createEvent(SessionEventType.ContextReloaded, { summary: branch.message }, traceContext);
  await this.appendEvent(event, traceContext);
  return branch.message;
}
