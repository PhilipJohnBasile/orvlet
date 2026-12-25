/* eslint-disable max-lines -- the projection state, V4 Swing and offline replacement belong to the same consistency boundary. */
import { isDeepStrictEqual } from "node:util";
import type { OrvletTaskMeta } from "@orvlet/shared/orvlet-task-types-core";
import type { OrvletArchivedTaskDeletionResult } from "@orvlet/services/session/orvletTaskService";
import {
  CONTROLLER_TASKS_INDEX_TOPIC,
  CONTROLLER_WORKSPACES_TOPIC,
  type ControllerSubscribeResult,
  type WindowHostControllerTaskDelta,
  type WindowHostControllerTaskFrame,
  type WindowHostControllerTaskRow,
  type WindowHostControllerTopic,
  type WindowHostControllerWorkspaceDelta,
  type WindowHostControllerWorkspaceFact,
  type WindowHostControllerWorkspaceFrame,
  type WindowHostTaskAddress,
} from "@orvlet/shared/orvlet-protocol-v4";

export type WindowHostControllerSourceScope =
  | {
      kind: "local";
      workspacePath: string;
      workspaceIdentity?: string;
    }
  | {
      kind: "remote";
      remoteSessionId: string;
      workspacePath: string;
      workspaceIdentity: string;
    };

interface WindowHostControllerTaskMembership {
  meta: OrvletTaskMeta;
  membership: {
    pinned: boolean;
    archived: boolean;
    active: boolean;
  };
  searchSnippets?: string[];
}

export interface WindowHostControllerSessionOverlay {
  taskId: string;
  liveStatus: WindowHostControllerTaskRow["liveStatus"];
  title?: string;
  titleSource?: "default" | "generated" | "custom";
  updatedAt?: number;
  pendingInteraction?: OrvletTaskMeta["pendingInteraction"];
  activity?: NonNullable<WindowHostControllerTaskRow["activity"]>;
}

export type WindowHostControllerMutation =
  | { kind: "pin"; pinned: boolean }
  | { kind: "archive"; archived: boolean }
  | { kind: "delete" }
  | { kind: "delete-archived" }
  | { kind: "delete-archived-batch"; taskIds: string[] }
  | { kind: "mark-read"; expectedUnreadAt?: number }
  | { kind: "mark-unread" }
  | { kind: "open" }
  | { kind: "resume" };

export type WindowHostControllerMutationResult = void | boolean | OrvletArchivedTaskDeletionResult;

interface ControllerSource {
  scope: WindowHostControllerSourceScope;
  sourceAvailability: "online" | "offline";
  connectionState: WindowHostControllerWorkspaceFact["connectionState"];
  memberships: Map<string, WindowHostControllerTaskMembership>;
  overlays: Map<string, WindowHostControllerSessionOverlay>;
  rows: Map<string, WindowHostControllerTaskRow>;
  mutate: (
    address: WindowHostTaskAddress,
    mutation: WindowHostControllerMutation,
  ) => Promise<WindowHostControllerMutationResult> | WindowHostControllerMutationResult;
}

interface ControllerSubscriber {
  topic: WindowHostControllerTopic;
  subscriptionId: string;
  onFrame: (frame: WindowHostControllerTaskFrame | WindowHostControllerWorkspaceFrame) => void;
}

interface TopicState {
  logEpoch: string;
  seq: number;
}

function sourceKey(scope: WindowHostControllerSourceScope): string {
  const workspaceKey = scope.workspaceIdentity?.trim() || scope.workspacePath;
  return scope.kind === "remote"
    ? `remote\0${scope.remoteSessionId}\0${workspaceKey}`
    : `local\0${workspaceKey}`;
}

function addressFor(scope: WindowHostControllerSourceScope, taskId: string): WindowHostTaskAddress {
  return {
    ...(scope.kind === "remote" ? { remoteSessionId: scope.remoteSessionId } : {}),
    workspacePath: scope.workspacePath,
    ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
    taskId,
  };
}

function taskKey(address: WindowHostTaskAddress): string {
  return `${address.remoteSessionId ?? "local"}\0${address.workspaceIdentity?.trim() || address.workspacePath}\0${address.taskId}`;
}

function defaultLiveStatus(meta: OrvletTaskMeta): WindowHostControllerTaskRow["liveStatus"] {
  // live overlay Lack of evidence is not present runtime; SQLite in running/interaction
  // It may be a removal from the previous process and cannot be reinterpreted as the current running or waiting facts.
  switch (meta.status) {
    case "completed":
      return "completed";
    case "error":
      return "error";
    default:
      return "idle";
  }
}

function statusFromActivity(
  activity: NonNullable<WindowHostControllerSessionOverlay["activity"]>,
): OrvletTaskMeta["status"] {
  switch (activity.phase) {
    case "prewarming":
    case "running":
      return "running";
    case "completedSuccess":
    case "completedInterrupted":
      return "completed";
    case "error":
      return "error";
    case "draft":
      return undefined;
  }
}

function buildSourceRows(source: ControllerSource): Map<string, WindowHostControllerTaskRow> {
  const rows = new Map<string, WindowHostControllerTaskRow>();
  for (const membership of source.memberships.values()) {
    const overlay = source.overlays.get(membership.meta.taskId);
    const shouldUseOverlayTitle =
      overlay?.title != null &&
      (membership.meta.titleOverridden !== true || overlay.titleSource === "custom");
    const meta = overlay
      ? {
          ...membership.meta,
          ...(shouldUseOverlayTitle ? { title: overlay.title } : {}),
          ...(overlay.titleSource === "custom" ? { titleOverridden: true } : {}),
          ...(overlay.updatedAt != null ? { updatedAt: overlay.updatedAt } : {}),
          ...(overlay.activity ? { status: statusFromActivity(overlay.activity) } : {}),
          pendingInteraction: overlay.pendingInteraction,
        }
      : membership.meta;
    const address = addressFor(source.scope, meta.taskId);
    rows.set(taskKey(address), {
      address,
      meta,
      membership: membership.membership,
      sourceAvailability: source.sourceAvailability,
      liveStatus: overlay?.liveStatus ?? defaultLiveStatus(meta),
      ...(overlay?.activity ? { activity: overlay.activity } : {}),
      ...(membership.searchSnippets ? { searchSnippets: membership.searchSnippets } : {}),
    });
  }
  return rows;
}

function validateMembershipScope(
  scope: WindowHostControllerSourceScope,
  membership: WindowHostControllerTaskMembership,
): void {
  if (
    membership.meta.workspacePath !== scope.workspacePath ||
    membership.meta.workspaceIdentity !== scope.workspaceIdentity
  ) {
    throw new Error(
      `task-index membership and source scope not matched, taskId=${membership.meta.taskId}`,
    );
  }
}

function workspaceFact(source: ControllerSource): WindowHostControllerWorkspaceFact {
  return {
    ...(source.scope.kind === "remote" ? { remoteSessionId: source.scope.remoteSessionId } : {}),
    workspacePath: source.scope.workspacePath,
    ...(source.scope.workspaceIdentity
      ? { workspaceIdentity: source.scope.workspaceIdentity }
      : {}),
    sourceAvailability: source.sourceAvailability,
    connectionState: source.connectionState,
  };
}

function isCriticalControllerTaskDelta(delta: WindowHostControllerTaskDelta): boolean {
  if (delta.op === "task.removed") return true;
  const { task } = delta;
  if (
    task.liveStatus === "waiting" ||
    task.liveStatus === "completed" ||
    task.liveStatus === "error"
  ) {
    return true;
  }
  if (
    task.activity?.phase === "completedSuccess" ||
    task.activity?.phase === "completedInterrupted" ||
    task.activity?.phase === "error"
  ) {
    return true;
  }
  return false;
}

export function createWindowHostControllerProjection(options: {
  createId: () => string;
  /** Coalesce window (ms) for rapid non-focused background overlay bursts; 0 disables delay. */
  backgroundOverlayCoalesceMs?: number;
}) {
  const sources = new Map<string, ControllerSource>();
  const subscribers = new Map<string, ControllerSubscriber>();
  const topicStates: Record<WindowHostControllerTopic, TopicState> = {
    [CONTROLLER_TASKS_INDEX_TOPIC]: { logEpoch: options.createId(), seq: 0 },
    [CONTROLLER_WORKSPACES_TOPIC]: { logEpoch: options.createId(), seq: 0 },
  };
  const backgroundOverlayCoalesceMs = Math.max(0, options.backgroundOverlayCoalesceMs ?? 0);
  let focusedTaskKey: string | null = null;
  const pendingBackgroundDeltas = new Map<string, WindowHostControllerTaskDelta>();
  let pendingOverlayTimer: ReturnType<typeof setTimeout> | null = null;

  function flushPendingBackgroundDeltas(): void {
    if (pendingOverlayTimer !== null) {
      clearTimeout(pendingOverlayTimer);
      pendingOverlayTimer = null;
    }
    if (pendingBackgroundDeltas.size === 0) return;
    const coalesced = Array.from(pendingBackgroundDeltas.values());
    pendingBackgroundDeltas.clear();
    publishTaskDeltasImmediate(coalesced);
  }

  function scheduleBackgroundOverlayFlush(): void {
    if (pendingOverlayTimer !== null || backgroundOverlayCoalesceMs <= 0) return;
    pendingOverlayTimer = setTimeout(() => {
      pendingOverlayTimer = null;
      flushPendingBackgroundDeltas();
    }, backgroundOverlayCoalesceMs);
    (pendingOverlayTimer as { unref?: () => void }).unref?.();
  }

  function allRows(): WindowHostControllerTaskRow[] {
    return Array.from(sources.values())
      .flatMap((source) => Array.from(source.rows.values()))
      .sort(
        (left, right) =>
          right.meta.updatedAt - left.meta.updatedAt ||
          taskKey(left.address).localeCompare(taskKey(right.address)),
      );
  }

  function allWorkspaceFacts(): WindowHostControllerWorkspaceFact[] {
    return Array.from(sources.values(), workspaceFact).sort((left, right) => {
      const leftKey = `${left.remoteSessionId ?? "local"}\0${left.workspaceIdentity ?? left.workspacePath}`;
      const rightKey = `${right.remoteSessionId ?? "local"}\0${right.workspaceIdentity ?? right.workspacePath}`;
      return leftKey.localeCompare(rightKey);
    });
  }

  function snapshotFrame(
    subscriber: ControllerSubscriber,
  ): WindowHostControllerTaskFrame | WindowHostControllerWorkspaceFrame {
    const state = topicStates[subscriber.topic];
    const common = {
      subscriptionId: subscriber.subscriptionId,
      logEpoch: state.logEpoch,
      fromSeq: 0,
      toSeq: state.seq,
      sentAt: Date.now(),
    };
    if (subscriber.topic === CONTROLLER_TASKS_INDEX_TOPIC) {
      return {
        ...common,
        topic: CONTROLLER_TASKS_INDEX_TOPIC,
        payload: {
          kind: "snapshot",
          snapshot: {
            protocolVersion: 1,
            logEpoch: state.logEpoch,
            tasks: allRows(),
          },
        },
      };
    }
    return {
      ...common,
      topic: CONTROLLER_WORKSPACES_TOPIC,
      payload: {
        kind: "snapshot",
        snapshot: {
          protocolVersion: 1,
          logEpoch: state.logEpoch,
          workspaces: allWorkspaceFacts(),
        },
      },
    };
  }

  function publishTaskDeltasImmediate(deltas: WindowHostControllerTaskDelta[]): void {
    if (deltas.length === 0) {
      return;
    }
    const state = topicStates[CONTROLLER_TASKS_INDEX_TOPIC];
    const fromSeq = state.seq;
    state.seq += 1;
    for (const subscriber of subscribers.values()) {
      if (subscriber.topic !== CONTROLLER_TASKS_INDEX_TOPIC) {
        continue;
      }
      subscriber.onFrame({
        topic: CONTROLLER_TASKS_INDEX_TOPIC,
        subscriptionId: subscriber.subscriptionId,
        logEpoch: state.logEpoch,
        fromSeq,
        toSeq: state.seq,
        sentAt: Date.now(),
        payload: { kind: "deltas", deltas },
      });
    }
  }

  function publishTaskDeltas(
    deltas: WindowHostControllerTaskDelta[],
    options: { allowCoalesce?: boolean } = {},
  ): void {
    if (deltas.length === 0) {
      return;
    }
    if (!options.allowCoalesce || backgroundOverlayCoalesceMs <= 0) {
      flushPendingBackgroundDeltas();
      publishTaskDeltasImmediate(deltas);
      return;
    }
    const immediate: WindowHostControllerTaskDelta[] = [];
    for (const delta of deltas) {
      const key =
        delta.op === "task.removed" ? taskKey(delta.address) : taskKey(delta.task.address);
      if (key === focusedTaskKey || isCriticalControllerTaskDelta(delta)) {
        pendingBackgroundDeltas.delete(key);
        immediate.push(delta);
      } else {
        pendingBackgroundDeltas.set(key, delta);
      }
    }
    if (immediate.length > 0) {
      publishTaskDeltasImmediate(immediate);
    }
    if (pendingBackgroundDeltas.size > 0) {
      scheduleBackgroundOverlayFlush();
    }
  }

  function publishWorkspaceDeltas(deltas: WindowHostControllerWorkspaceDelta[]): void {
    if (deltas.length === 0) {
      return;
    }
    const state = topicStates[CONTROLLER_WORKSPACES_TOPIC];
    const fromSeq = state.seq;
    state.seq += 1;
    for (const subscriber of subscribers.values()) {
      if (subscriber.topic !== CONTROLLER_WORKSPACES_TOPIC) {
        continue;
      }
      subscriber.onFrame({
        topic: CONTROLLER_WORKSPACES_TOPIC,
        subscriptionId: subscriber.subscriptionId,
        logEpoch: state.logEpoch,
        fromSeq,
        toSeq: state.seq,
        sentAt: Date.now(),
        payload: { kind: "deltas", deltas },
      });
    }
  }

  function requireSource(scope: WindowHostControllerSourceScope): ControllerSource {
    const source = sources.get(sourceKey(scope));
    if (!source) {
      throw new Error(
        `No with scope matched Controller source, workspacePath=${scope.workspacePath}`,
      );
    }
    return source;
  }

  return {
    registerSource(params: {
      scope: WindowHostControllerSourceScope;
      mutate: ControllerSource["mutate"];
    }): void {
      if (params.scope.kind === "remote" && !params.scope.workspaceIdentity.trim()) {
        throw new Error("remote Controller source must be carried workspaceIdentity");
      }
      const key = sourceKey(params.scope);
      const existing = sources.get(key);
      if (existing) {
        existing.mutate = params.mutate;
        return;
      }
      sources.set(key, {
        scope: params.scope,
        sourceAvailability: "offline",
        connectionState: "connecting",
        memberships: new Map(),
        overlays: new Map(),
        rows: new Map(),
        mutate: params.mutate,
      });
    },

    replaceSourceSnapshot(params: {
      scope: WindowHostControllerSourceScope;
      taskIndex: WindowHostControllerTaskMembership[];
      sessionsIndex: WindowHostControllerSessionOverlay[];
      replacesScope?: WindowHostControllerSourceScope;
    }): void {
      const source = requireSource(params.scope);
      const previousWorkspaceFact = workspaceFact(source);
      const currentSourceKey = sourceKey(params.scope);
      const replacementCandidate = params.replacesScope
        ? sources.get(sourceKey(params.replacesScope))
        : undefined;
      const replacedSource =
        replacementCandidate && sourceKey(replacementCandidate.scope) !== currentSourceKey
          ? replacementCandidate
          : undefined;
      if (replacedSource) {
        // Reconnected remoteSessionId It will change; first remove the old in memory source, Use another one task delta frame
        // Published simultaneously old removals + new upserts, Consumers don’t see the medium empty projections.
        sources.delete(sourceKey(replacedSource.scope));
      }
      const previousRows = source.rows;
      const nextMemberships = new Map<string, WindowHostControllerTaskMembership>();
      for (const membership of params.taskIndex) {
        validateMembershipScope(params.scope, membership);
        const address = addressFor(params.scope, membership.meta.taskId);
        nextMemberships.set(taskKey(address), membership);
      }
      source.memberships = nextMemberships;
      source.overlays = new Map(params.sessionsIndex.map((overlay) => [overlay.taskId, overlay]));
      source.sourceAvailability = "online";
      const nextRows = buildSourceRows(source);
      source.rows = nextRows;
      source.connectionState = "online";

      const deltas: WindowHostControllerTaskDelta[] = [];
      for (const previous of replacedSource?.rows.values() ?? []) {
        deltas.push({ op: "task.removed", address: previous.address });
      }
      for (const [key, previous] of previousRows) {
        if (!nextRows.has(key)) {
          deltas.push({ op: "task.removed", address: previous.address });
        }
      }
      for (const task of nextRows.values()) {
        const previous = previousRows.get(taskKey(task.address));
        if (!previous || !isDeepStrictEqual(previous, task)) {
          deltas.push({ op: "task.upserted", task });
        }
      }
      publishTaskDeltas(deltas);
      const nextWorkspaceFact = workspaceFact(source);
      const workspaceDeltas: WindowHostControllerWorkspaceDelta[] = [
        ...(replacedSource
          ? [
              {
                op: "workspace.removed" as const,
                ...(replacedSource.scope.kind === "remote"
                  ? { remoteSessionId: replacedSource.scope.remoteSessionId }
                  : {}),
                workspacePath: replacedSource.scope.workspacePath,
                ...(replacedSource.scope.workspaceIdentity
                  ? { workspaceIdentity: replacedSource.scope.workspaceIdentity }
                  : {}),
              },
            ]
          : []),
        ...(!isDeepStrictEqual(previousWorkspaceFact, nextWorkspaceFact) || replacedSource
          ? [{ op: "workspace.upserted" as const, workspace: nextWorkspaceFact }]
          : []),
      ];
      publishWorkspaceDeltas(workspaceDeltas);
    },

    replaceSourceSessionOverlays(
      scope: WindowHostControllerSourceScope,
      sessionsIndex: WindowHostControllerSessionOverlay[],
    ): void {
      const source = requireSource(scope);
      const previousRows = source.rows;
      source.overlays = new Map(sessionsIndex.map((overlay) => [overlay.taskId, overlay]));
      source.rows = buildSourceRows(source);
      const deltas: WindowHostControllerTaskDelta[] = [];
      for (const task of source.rows.values()) {
        const previous = previousRows.get(taskKey(task.address));
        if (!previous || !isDeepStrictEqual(previous, task)) {
          deltas.push({ op: "task.upserted", task });
        }
      }
      publishTaskDeltas(deltas, { allowCoalesce: true });
    },

    setFocusedTask(address: WindowHostTaskAddress | null): void {
      focusedTaskKey = address ? taskKey(address) : null;
      if (focusedTaskKey && pendingBackgroundDeltas.has(focusedTaskKey)) {
        const delta = pendingBackgroundDeltas.get(focusedTaskKey)!;
        pendingBackgroundDeltas.delete(focusedTaskKey);
        publishTaskDeltasImmediate([delta]);
      }
    },

    flushPendingOverlays(): void {
      flushPendingBackgroundDeltas();
    },

    disconnectSource(scope: WindowHostControllerSourceScope): void {
      const source = requireSource(scope);
      source.sourceAvailability = "offline";
      source.connectionState = "disconnected";
      const deltas: WindowHostControllerTaskDelta[] = [];
      for (const [key, row] of source.rows) {
        const offlineRow = { ...row, sourceAvailability: "offline" as const };
        source.rows.set(key, offlineRow);
        deltas.push({ op: "task.upserted", task: offlineRow });
      }
      publishTaskDeltas(deltas);
      publishWorkspaceDeltas([{ op: "workspace.upserted", workspace: workspaceFact(source) }]);
    },

    removeSource(scope: WindowHostControllerSourceScope): void {
      const key = sourceKey(scope);
      const source = sources.get(key);
      if (!source) {
        return;
      }
      sources.delete(key);
      publishTaskDeltas(
        Array.from(source.rows.values(), (task) => ({
          op: "task.removed" as const,
          address: task.address,
        })),
      );
      publishWorkspaceDeltas([
        {
          op: "workspace.removed",
          ...(scope.kind === "remote" ? { remoteSessionId: scope.remoteSessionId } : {}),
          workspacePath: scope.workspacePath,
          ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
        },
      ]);
    },

    getTasks: allRows,
    getGroupedTaskFacts(): WindowHostControllerTaskRow[] {
      return allRows().filter((task) => !task.address.remoteSessionId);
    },

    async mutate(
      address: WindowHostTaskAddress,
      mutation: WindowHostControllerMutation,
    ): Promise<WindowHostControllerMutationResult> {
      const source = Array.from(sources.values()).find((candidate) => {
        if (candidate.scope.workspacePath !== address.workspacePath) {
          return false;
        }
        if (candidate.scope.workspaceIdentity !== address.workspaceIdentity) {
          return false;
        }
        if (candidate.scope.kind === "remote") {
          return candidate.scope.remoteSessionId === address.remoteSessionId;
        }
        return address.remoteSessionId == null;
      });
      if (
        !source ||
        (mutation.kind !== "delete-archived" &&
          mutation.kind !== "delete-archived-batch" &&
          !source.rows.has(taskKey(address)))
      ) {
        throw new Error("Not matched with the address source");
      }
      if (source.sourceAvailability !== "online") {
        if (source.scope.kind === "remote") {
          throw new Error("remote source Current offline, prohibited list writing operations");
        }
        throw new Error("local source Currently unavailable");
      }
      return source.mutate(address, mutation);
    },

    subscribe(params: {
      topic: WindowHostControllerTopic;
      onFrame: ControllerSubscriber["onFrame"];
    }): ControllerSubscribeResult["ack"] & {
      ack: ControllerSubscribeResult["ack"];
      dispose(): void;
    } {
      const subscriptionId = options.createId();
      const subscriber: ControllerSubscriber = {
        topic: params.topic,
        subscriptionId,
        onFrame: params.onFrame,
      };
      subscribers.set(subscriptionId, subscriber);
      const state = topicStates[params.topic];
      const ack: ControllerSubscribeResult["ack"] = {
        subscriptionId,
        mode: "snapshot",
        logEpoch: state.logEpoch,
      };
      params.onFrame(snapshotFrame(subscriber));
      return {
        ...ack,
        ack,
        dispose() {
          subscribers.delete(subscriptionId);
        },
      };
    },

    resync(subscriptionId: string): ControllerSubscribeResult["ack"] {
      const subscriber = subscribers.get(subscriptionId);
      if (!subscriber) {
        throw new Error(`not found Controller subscription, subscriptionId=${subscriptionId}`);
      }
      paramsOnFrameSafe(subscriber, snapshotFrame(subscriber));
      const state = topicStates[subscriber.topic];
      return { subscriptionId, mode: "snapshot", logEpoch: state.logEpoch };
    },
  };
}

function paramsOnFrameSafe(
  subscriber: ControllerSubscriber,
  frame: WindowHostControllerTaskFrame | WindowHostControllerWorkspaceFrame,
): void {
  subscriber.onFrame(frame);
}
