// Forking an external agent's task (specs/external-agents.md, "Fork and rewind", row 3102). The conversation is copied by Orvlet; the
// agent's own session must not be shared by the two tasks. When the fork keeps every turn and the agent has a native fork (`session/fork`),
// the new task is bound to the agent's forked session. Otherwise (the fork drops later turns, which the agent's session would still
// remember, or the agent cannot fork) the new task starts a fresh agent session and carries the kept conversation as a handoff.
import { EXTERNAL_AGENT_SESSION_ENTRY_TYPE } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";

export interface ExternalAgentForkOutcome {
  native: boolean;
  message: string;
}

/** Writes the forked task's agent binding. No-op (undefined) for an Orvlet task. */
export async function bindForkedExternalAgentSession(
  this: AgentRuntimeInternal,
  options: { forkedSessionId: string; droppedMessages: boolean },
): Promise<ExternalAgentForkOutcome | undefined> {
  const port = this.externalAgent;
  const store = this.sessionStore;
  if (!port || !store?.saveSessionEntry) return undefined;
  const binding: Record<string, unknown> = { ...port.binding() };
  let outcome: ExternalAgentForkOutcome;
  if (!options.droppedMessages && port.forkSession) {
    const branch = await port.forkSession(this.workingDirectory);
    outcome = { native: branch.native, message: branch.message };
    if (branch.native && branch.acpSessionId) binding.acpSessionId = branch.acpSessionId;
    else delete binding.acpSessionId;
  } else {
    delete binding.acpSessionId;
    outcome = {
      native: false,
      message: options.droppedMessages
        ? `${port.title} keeps the later turns in its own session, so the fork starts a fresh ${port.title} session from the kept conversation.`
        : `${port.title} cannot fork its own session; the fork starts a fresh session from the conversation.`,
    };
  }
  const now = Date.now();
  await store.saveSessionEntry({
    id: `${options.forkedSessionId}:${EXTERNAL_AGENT_SESSION_ENTRY_TYPE}`,
    sessionID: options.forkedSessionId,
    type: EXTERNAL_AGENT_SESSION_ENTRY_TYPE,
    touchSession: false,
    time: { created: now, updated: now },
    data: binding,
  } as never);
  return outcome;
}
