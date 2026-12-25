// GUI-less adapter for the existing Local Host. Lists and snapshots remain runtime projections.
import type { IOrvletAgentService } from "@orvlet/services/orvlet-agent/orvletAgent";
import { RemoteControlRelay } from "@orvlet/services/remote-control/remoteControlRelay";
import { dispatchRemoteAction } from "@orvlet/shared/remote-control-policy/ownerAdapter";
import { projectRemoteTaskDetail, remoteStatusOf, type RemoteFormat } from "@orvlet/shared/remote-control-policy/remoteControlProjection";
import { remoteStartFirstInput } from "@orvlet/shared/remote-control-policy/startInput";
import type { RemoteTaskSummary } from "@orvlet/shared";
import { SessionDataLayer, type SessionLease } from "./SessionDataLayer.js";
import { createAgentConversationTransport } from "./agentConversationTransport.js";
import { logger } from "./logger.js";
import { createCommandEnvelope } from "./commandFactory.js";

export interface RemoteLocalWorkspace {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

/** One instance per exact Local Host workspace. It does not create an agent loop or approval broker. */
export function createRemoteControlLocalHost(input: {
  agent: IOrvletAgentService;
  workspaces: readonly RemoteLocalWorkspace[];
  format: RemoteFormat;
  now(): number;
  sentMessages: ConstructorParameters<typeof RemoteControlRelay>[0]["sentMessages"];
}) {
  const scopes = new Map<string, {
    target: RemoteLocalWorkspace;
    transport: ReturnType<typeof createAgentConversationTransport>;
    layer: SessionDataLayer;
  }>();
  for (const target of input.workspaces) {
    const identity = target.workspaceIdentity?.trim() || target.workspacePath;
    // Remote attachments require their own connected service facade; a local path never adopts one.
    if (target.remoteSessionId) throw new Error("A remote workspace requires its connected Host service facade.");
    if (scopes.has(identity)) throw new Error("The same workspace identity was supplied twice.");
    const transport = createAgentConversationTransport(input.agent, target);
    scopes.set(identity, { target, transport, layer: new SessionDataLayer({ transport, keepWarmMs: 0 }) });
  }
  const tasks = new Map<string, { scope: typeof scopes extends Map<string, infer V> ? V : never; title: string }>();
  const watches = new Map<string, { lease: SessionLease; off: () => void }>();
  const actions = new Set<() => void>();
  let disposed = false;
  let refreshing: Promise<void> | null = null;
  const relay = new RemoteControlRelay({
    now: input.now,
    windowOrder: () => disposed ? [] : [1],
    sentMessages: input.sentMessages,
    sendWindowState: (_owner, state) => {
      const requested = new Set(state.active ? state.watchedTaskIds : []);
      for (const [id, watch] of watches) {
        if (!requested.has(id)) { watch.off(); watch.lease.release(); watches.delete(id); }
      }
      for (const id of requested) {
        if (watches.has(id)) continue;
        const task = tasks.get(id);
        if (!task) { relay.publishDetail(1, { taskId: id, detail: null }); continue; }
        const lease = task.scope.layer.acquire(id);
        const publish = () => {
          if (disposed) return;
          const snapshot = lease.store.getState().snapshot;
          if (snapshot?.sessionId === id) relay.publishDetail(1, {
            taskId: id,
            detail: projectRemoteTaskDetail(snapshot, task.title, input.format, { includePrivateShell: true }),
          });
        };
        watches.set(id, { lease, off: lease.store.subscribe(publish) });
        publish();
      }
    },
    sendAction: (_owner, action) => {
      const task = tasks.get(action.taskId);
      if (!task || disposed) return false;
      let cancel: (() => void) | undefined;
      let finished = false;
      cancel = dispatchRemoteAction({
        acquire: (id) => task.scope.layer.acquire(id),
        createCommand: createCommandEnvelope,
        sendCommand: (command) => task.scope.transport.sendCommand(command),
      }, action, (result) => {
        finished = true;
        if (cancel) actions.delete(cancel);
        if (!disposed) relay.resolveAction(1, { actionId: action.actionId, ...result });
      });
      if (!finished) actions.add(cancel);
      return true;
    },
    sendStart: (_owner, start) => {
      const scope = scopes.get(start.workspace);
      if (disposed || !scope || start.remote || start.model) return false;
      const envelope = createCommandEnvelope({
        type: "createSession", sessionId: null,
        // Relayed from outside this Mac's own window: a remote-bridge turn (row #3453).
        payload: { workspaceId: start.workspace, firstInput: { ...remoteStartFirstInput(start.prompt, undefined, start.files), turnOrigin: "remote-bridge" }, startedFromDispatch: true },
      });
      void scope.transport.sendCommand(envelope).then((ack) => {
        if (disposed) return;
        relay.resolveStart(1, ack.status === "accepted" && ack.result?.type === "createSession"
          ? { startId: start.startId, outcome: "done", taskId: ack.result.sessionId, commandId: envelope.commandId }
          : { startId: start.startId, outcome: "failed", message: "The runtime refused the task start." });
        void refresh().catch((error: unknown) => logger.warn("Phone task list refresh failed", error));
      }, () => {
        if (!disposed) relay.resolveStart(1, { startId: start.startId, outcome: "failed", message: "The runtime could not start this task." });
      });
      return true;
    },
  });
  const refresh = (): Promise<void> => {
    if (disposed) return Promise.resolve();
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const next = new Map<typeof tasks extends Map<infer K, unknown> ? K : never, typeof tasks extends Map<string, infer V> ? V : never>();
      const summaries: RemoteTaskSummary[] = [];
      for (const scope of scopes.values()) {
        const sessions = await input.agent.listSessions({ ...scope.target, limit: 200 });
        if (disposed) return;
        for (const session of sessions) {
          if (next.has(session.sessionId)) throw new Error("Task identity is ambiguous across workspace owners.");
          next.set(session.sessionId, { scope, title: session.title });
          const snapshot = watches.get(session.sessionId)?.lease.store.getState().snapshot;
          summaries.push({
            taskId: session.sessionId, title: session.title, project: scope.target.workspacePath,
            remote: false, status: snapshot ? remoteStatusOf(snapshot) : session.status === "running" ? "running" : session.status === "waiting" ? "approval" : session.status === "error" ? "failed" : session.status === "paused" ? "stopped" : "done", since: session.updatedAt,
          });
        }
      }
      tasks.clear();
      for (const [id, task] of next) tasks.set(id, task);
      relay.publishTasks(1, summaries, { startTargets: [...scopes.keys()].map((workspace) => ({ workspace, remote: false })), models: [] });
    })().finally(() => { refreshing = null; });
    return refreshing;
  };
  return {
    relay,
    refresh,
    dispose() {
      disposed = true;
      for (const cancel of actions) cancel();
      actions.clear();
      for (const watch of watches.values()) { watch.off(); watch.lease.release(); }
      watches.clear();
      for (const scope of scopes.values()) scope.layer.dispose();
      tasks.clear();
    },
  };
}
