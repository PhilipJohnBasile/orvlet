import { openCodeTaskTargetSchema } from "@orvlet/shared/opencode-server";
// The runtime owns the durable native identity of the external agent (specs/external-agents.md and
// specs/ag-ui-agents.md): the ACP session id, or the AG-UI thread id. The adapter must await this
// save before its first prompt: settlement is too late if the process is interrupted.
import {
  EXTERNAL_AGENT_SESSION_ENTRY_TYPE,
  type ExternalAgentBindingData,
  type ExternalAgentPort,
} from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import type { ActiveTurnSteeringState } from "../types.js";
import { saveAiSessionRef } from "./ai-runs.js";
import { throwIfTurnAborted } from "../helpers/turn-errors.js";

function sameBinding(left: ExternalAgentBindingData, right: ExternalAgentBindingData): boolean {
  return left.version === right.version && left.agentId === right.agentId && left.title === right.title &&
    left.integration === right.integration &&
    left.useWorktree === right.useWorktree && left.acpSessionId === right.acpSessionId &&
    left.aguiThreadId === right.aguiThreadId && left.openCodeServerUrl === right.openCodeServerUrl &&
    JSON.stringify(left.openCodeTarget) === JSON.stringify(right.openCodeTarget) &&
    left.cwd === right.cwd && left.active === right.active &&
    left.worktree?.path === right.worktree?.path && left.worktree?.branch === right.worktree?.branch &&
    left.worktree?.baseCommit === right.worktree?.baseCommit;
}

/** The durable native identity of the agent: an ACP session id, or an AG-UI thread id. */
function nativeIdentity(binding: ExternalAgentBindingData): string | undefined {
  const acp = typeof binding.acpSessionId === "string" ? binding.acpSessionId.trim() : "";
  const agui = typeof binding.aguiThreadId === "string" ? binding.aguiThreadId.trim() : "";
  const server = openCodeTaskTargetSchema.safeParse(binding.openCodeTarget);
  return acp || agui || (server.success ? JSON.stringify(server.data) : undefined);
}

export function createExternalAgentSessionReady(
  runtime: AgentRuntimeInternal,
  port: ExternalAgentPort,
  activeTurn: ActiveTurnSteeringState | undefined,
  cwd: string,
  signal: AbortSignal,
): (binding: ExternalAgentBindingData) => Promise<void> {
  const sessionId = runtime.sessionId;
  const store = runtime.sessionStore;
  const branchGeneration = runtime.branchGeneration;
  const assertOwner = () => {
    throwIfTurnAborted(signal);
    if (!activeTurn || runtime.activeTurn !== activeTurn || runtime.externalAgent !== port ||
      runtime.sessionId !== sessionId || runtime.sessionStore !== store ||
      runtime.branchGeneration !== branchGeneration || runtime.shuttingDown) {
      throw new Error("The external agent session owner changed. No prompt was sent.");
    }
  };
  return async (binding) => {
    assertOwner();
    if (!runtime.sessionPersisted || !store?.saveSessionEntry) {
      throw new Error("The external agent session identity cannot be saved. No prompt was sent.");
    }
    if (!binding || binding.version !== 1 || binding.agentId !== port.agentId ||
      binding.title !== port.title || typeof binding.useWorktree !== "boolean" ||
      !nativeIdentity(binding) ||
      binding.cwd !== cwd || binding.active === false ||
      (binding.worktree && (typeof binding.worktree.path !== "string" ||
        typeof binding.worktree.branch !== "string" || typeof binding.worktree.baseCommit !== "string")) ||
      !sameBinding(binding, port.binding())) {
      throw new Error("The external agent returned an invalid session binding. No prompt was sent.");
    }
    const snapshot = { ...binding, ...(binding.openCodeTarget ? { openCodeTarget: { ...binding.openCodeTarget } } : {}), ...(binding.worktree ? { worktree: { ...binding.worktree } } : {}) };
    const now = Date.now();
    try {
      await store.saveSessionEntry({
        id: `${sessionId}:${EXTERNAL_AGENT_SESSION_ENTRY_TYPE}`,
        sessionID: sessionId,
        type: EXTERNAL_AGENT_SESSION_ENTRY_TYPE,
        touchSession: false,
        time: { created: now, updated: now },
        data: snapshot,
      });
      await saveAiSessionRef(store, sessionId, snapshot);
    } catch (cause) {
      throw new Error("The external agent session identity could not be saved. No prompt was sent.", { cause });
    }
    assertOwner();
    if (!runtime.sessionPersisted || !sameBinding(snapshot, port.binding())) {
      throw new Error("The external agent session binding changed. No prompt was sent.");
    }
  };
}
