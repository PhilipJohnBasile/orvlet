// Live agent presence in the open file (specs/ghost-caret-indicators.md, "Data path and ownership"):
// reads the workspace's sessions index for running tasks and their running subagents, leases their
// conversations from the shared workspace connection (the same subscriptions the task panes use) and
// derives each one's focus on this file from its tool calls. Read-only; nothing is stored.
import { useEffect, useMemo, useState } from "react";
import type { SessionSummary } from "@orvlet/shared/orvlet-protocol-v4";
import { acquireSessionsIndex, releaseSessionsIndex, type SessionsIndexAgentService } from "@/v4/sessionsIndexRegistry.js";
import { acquireWorkspaceConnection, type WorkspaceConnectionAgentService } from "@/v4/workspaceConnectionRegistry.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { agentActorLabel, agentColorIndex, deriveAgentFileFocus, type AgentPresence } from "./agentPresence.js";

const MAX_TASKS = 4;
const MAX_ACTORS = 12;
/** How often recent focuses are re-evaluated (they expire after 20 s). */
const TICK_MS = 2_000;
/** The most often presence is recomputed while conversations stream. */
export const RECOMPUTE_MS = 250;

interface Actor {
  sessionId: string;
  label: string;
}

/** Pure: running tasks (newest activity first) and their running subagents, bounded. */
export function runningActors(sessions: readonly SessionSummary[]): Actor[] {
  const running = sessions
    .filter((session) => (session.phase === "running" || session.phase === "prewarming") && !session.sessionEnded)
    .sort((left, right) => right.lastActivityAt - left.lastActivityAt)
    .slice(0, MAX_TASKS);
  const actors: Actor[] = [];
  for (const session of running) {
    actors.push({ sessionId: session.sessionId, label: agentActorLabel({ kind: "task", title: session.title }) });
    for (const subagent of session.activity?.subagents ?? []) {
      actors.push({ sessionId: subagent.childSessionId, label: agentActorLabel({ kind: "subagent", subagentType: subagent.subagentType }) });
    }
  }
  return actors.slice(0, MAX_ACTORS);
}

/** Pair the resolved service with its owning endpoint; preferred editor ids are not authority. */
export function agentPresenceConnectionTarget(resolution: {
  rpcReady: boolean;
  isRemoteTarget: boolean;
  remoteSessionId: string | null;
  services: { orvletAgentService?: WorkspaceConnectionAgentService & SessionsIndexAgentService };
}): {
  agentService: (WorkspaceConnectionAgentService & SessionsIndexAgentService) | null;
  remoteSessionId?: string;
} {
  const ready = resolution.rpcReady && (!resolution.isRemoteTarget || Boolean(resolution.remoteSessionId));
  return {
    agentService: ready ? (resolution.services.orvletAgentService ?? null) : null,
    ...(resolution.isRemoteTarget && resolution.remoteSessionId ? { remoteSessionId: resolution.remoteSessionId } : {}),
  };
}

export function useAgentPresence(input: {
  agentService: (WorkspaceConnectionAgentService & SessionsIndexAgentService) | null;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  filePath: string;
}): AgentPresence[] {
  const { agentService, workspacePath, workspaceIdentity, remoteSessionId, filePath } = input;
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const owner = useMemo(() => ({}), [agentService, workspaceKey, workspacePath, workspaceIdentity, remoteSessionId]);
  const view = useMemo(() => ({}), [owner, filePath]);
  const [actorState, setActorState] = useState<{ owner: object; key: string } | null>(null);
  const actorsKey = actorState?.owner === owner ? actorState.key : "[]";
  const [presenceState, setPresenceState] = useState<{ view: object; actorsKey: string; value: AgentPresence[] } | null>(null);

  // Running tasks and subagents of the workspace, from its sessions index.
  useEffect(() => {
    if (!agentService) {
      setActorState({ owner, key: "[]" });
      return;
    }
    const scope = { workspaceKey, workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), ...(remoteSessionId ? { endpointKey: remoteSessionId } : {}) };
    const store = acquireSessionsIndex(scope, agentService);
    const update = () => setActorState({ owner, key: JSON.stringify(runningActors(store.getSessions())) });
    update();
    const unsubscribe = store.subscribe(update);
    return () => {
      unsubscribe();
      releaseSessionsIndex(scope, store);
    };
  }, [agentService, owner, workspaceKey, workspacePath, workspaceIdentity, remoteSessionId]);

  const actors = useMemo(() => JSON.parse(actorsKey) as Actor[], [actorsKey]);

  // Their conversations' tool calls on this file.
  useEffect(() => {
    if (!agentService || actors.length === 0) {
      setPresenceState({ view, actorsKey, value: [] });
      return;
    }
    const connection = acquireWorkspaceConnection({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), ...(remoteSessionId ? { remoteSessionId } : {}) }, agentService);
    connection.activateRemoteService();
    const leases: { actor: Actor; lease: SessionLease }[] = actors.map((actor) => ({ actor, lease: connection.layer.acquire(actor.sessionId) }));
    let last = "";
    const recompute = () => {
      const now = Date.now();
      const next: AgentPresence[] = [];
      for (const { actor, lease } of leases) {
        const rows = lease.store.getState().snapshot?.rows.window ?? [];
        const focus = deriveAgentFileFocus(rows, filePath, workspacePath, now);
        if (focus) next.push({ ...focus, actorId: actor.sessionId, label: actor.label, colorIndex: agentColorIndex(actor.sessionId) });
      }
      const key = JSON.stringify(next.map((presence) => [presence.actorId, presence.toolCallId, presence.active, presence.line, presence.endLine, presence.locate, presence.endedAt && Math.round((now - presence.endedAt) / 1000)]));
      if (key === last) return;
      last = key;
      setPresenceState({ view, actorsKey, value: next });
    };
    // Streaming changes the projections often: recompute at most every RECOMPUTE_MS.
    let pending: ReturnType<typeof setTimeout> | null = null;
    const scheduleRecompute = () => {
      if (pending !== null) return;
      pending = setTimeout(() => {
        pending = null;
        recompute();
      }, RECOMPUTE_MS);
    };
    const unsubscribes = leases.map(({ lease }) => lease.store.subscribe(scheduleRecompute));
    recompute();
    const timer = setInterval(recompute, TICK_MS);
    return () => {
      clearInterval(timer);
      if (pending !== null) clearTimeout(pending);
      for (const unsubscribe of unsubscribes) unsubscribe();
      for (const { lease } of leases) lease.release();
      connection.release();
    };
  }, [agentService, actors, actorsKey, view, filePath, workspacePath, workspaceIdentity, remoteSessionId]);

  return presenceState?.view === view && presenceState.actorsKey === actorsKey ? presenceState.value : [];
}
