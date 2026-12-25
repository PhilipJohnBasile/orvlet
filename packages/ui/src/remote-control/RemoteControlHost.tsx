/* eslint-disable max-lines -- the window host keeps the reporting, action, start, artifact and provider-limit workers of one remote-control session together. */
// The window's side of remote control (specs/remote-control.md, "Ownership"). While Main runs the
// listener, it reports this window's tasks (the Agent Manager model), keeps a conversation lease on
// each task a paired device reads and reports its projection, and carries out device actions: it
// re-validates each against the live snapshot and sends the same command the Agent Manager sends,
// with this window's client id. It also starts tasks a paired device asked for, in an allowed
// project and always in Ask before changes, after re-validating the start against what it holds
// (specs/remote-control.md, "Starting tasks from a paired device"). Mounted once per main window;
// renders nothing visible apart from the notice that a task was started remotely.
import { useEffect, useMemo, useRef, useState } from "react";
import { sameRemoteStartTarget } from "@orvlet/shared";
import type {
  RemoteControlArtifactRequest,
  RemoteControlAction,
  RemoteControlActionResult,
  RemoteControlStart,
  RemoteControlState,
  RemoteControlTaskDetailReport,
  RemoteProviderLimit,
  RemoteStartTarget,
} from "@orvlet/shared";
import type { ProviderRateLimitSnapshot } from "@orvlet/shared/provider-rate-limits";
import type { AgentManagerEntry } from "@/agent-manager/agentManagerModel.js";
import { useAgentManagerData, useAgentManagerProjects } from "@/agent-manager/useAgentManagerData.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { RemoteArtifactRequests, type ArtifactOutcome } from "@/remote-control/RemoteArtifactWorkers.js";
import { RemotePhoneOps } from "@/remote-control/RemotePhoneOps.js";
import { RemoteStarts, useRemoteStartModels, type StartOutcome } from "@/remote-control/RemoteStartWorkers.js";
import { buildRemoteStartTargets, remoteStartTargetOf } from "@/remote-control/remoteControlStart.js";
import { setRemoteMessageSenders } from "@/remote-control/remoteControlAttribution.js";
import {
  buildPeerReadOnlyThreadList,
  buildRemoteProviderLimits,
  buildRemoteTaskList,
  projectRemoteTaskDetail,
  type RemoteFormat,
} from "@/remote-control/remoteControlProjection.js";
import { dispatchRemoteAction } from "@orvlet/shared/remote-control-policy/ownerAdapter";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import { useV4Conversation, V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";

const PUBLISH_DEBOUNCE_MS = 300;
const DETAIL_THROTTLE_MS = 250;
const SNAPSHOT_TIMEOUT_MS = 15_000;

function scopeOf(entry: AgentManagerEntry) {
  return {
    workspacePath: entry.workspacePath,
    ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
    ...(entry.remoteSessionId ? { remoteSessionId: entry.remoteSessionId } : {}),
  };
}

function RemoteTaskWatcher({
  taskId,
  title,
  format,
  publish,
}: {
  taskId: string;
  title: string;
  format: RemoteFormat;
  publish: (report: RemoteControlTaskDetailReport) => void;
}) {
  const { layer } = useV4Conversation();
  const latest = useRef({ title, format, publish });
  latest.current = { title, format, publish };

  useEffect(() => {
    const lease = layer.acquire(taskId);
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastSent = "";
    const send = () => {
      timer = null;
      const snapshot = lease.store.getState().snapshot;
      if (!snapshot || snapshot.sessionId !== taskId) return;
      // The owner's own paired device sees their private `!!` commands, as the Mac does.
      const detail = projectRemoteTaskDetail(snapshot, latest.current.title, latest.current.format, {
        includePrivateShell: true,
      });
      const serialized = JSON.stringify(detail);
      if (serialized === lastSent) return;
      lastSent = serialized;
      latest.current.publish({ taskId, detail });
    };
    const schedule = () => {
      if (timer === null) timer = setTimeout(send, DETAIL_THROTTLE_MS);
    };
    const unsubscribe = lease.store.subscribe(schedule);
    schedule();
    const unavailable = setTimeout(() => {
      if (!lastSent) latest.current.publish({ taskId, detail: null });
    }, SNAPSHOT_TIMEOUT_MS);
    return () => {
      if (timer !== null) clearTimeout(timer);
      clearTimeout(unavailable);
      unsubscribe();
      lease.release();
    };
  }, [layer, taskId]);

  return null;
}

function RemoteActionWorker({
  action,
  onDone,
}: {
  action: RemoteControlAction;
  onDone: (result: Omit<RemoteControlActionResult, "actionId">) => void;
}) {
  const { layer, sendCommand } = useV4Conversation();
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => dispatchRemoteAction({
    acquire: (taskId) => layer.acquire(taskId),
    createCommand: createCommandEnvelope,
    sendCommand: async (envelope) => {
      pendingCommandRegistry.record(envelope);
      const ack = await sendCommand(envelope);
      pendingCommandRegistry.applyAck(envelope, ack);
      return ack;
    },
  }, action, (result) => onDoneRef.current(result)), [action, layer, sendCommand]);

  return null;
}

function ActiveRemoteControl({
  limitsRefresh,
  watchedTaskIds,
  actions,
  onActionDone,
  allowed,
  starts,
  onStartDone,
  artifactRequests,
  onArtifactDone,
}: {
  limitsRefresh: number;
  watchedTaskIds: readonly string[];
  actions: readonly RemoteControlAction[];
  onActionDone: (action: RemoteControlAction, result: Omit<RemoteControlActionResult, "actionId">) => void;
  allowed: readonly RemoteStartTarget[];
  starts: readonly RemoteControlStart[];
  onStartDone: (start: RemoteControlStart, result: StartOutcome) => void;
  artifactRequests: readonly RemoteControlArtifactRequest[];
  onArtifactDone: (request: RemoteControlArtifactRequest, result: ArtifactOutcome) => void;
}) {
  const platform = useOptionalPlatform();
  const { intl } = useOrvletIntl();
  const format = useMemo<RemoteFormat>(
    () => (descriptor, values) => intl.formatMessage(descriptor, values),
    [intl],
  );
  const projects = useAgentManagerProjects(intl.formatMessage({ id: "workspaceSidebar.conversationsSection" }));
  const { groups } = useAgentManagerData(projects);
  const untitled = intl.formatMessage({ id: "agentManager.untitled" });
  const entries = useMemo(() => {
    const byTask = new Map<string, AgentManagerEntry>();
    for (const group of groups) for (const entry of group.entries) if (!byTask.has(entry.taskId)) byTask.set(entry.taskId, entry);
    return byTask;
  }, [groups]);
  const lastSentRef = useRef<string | null>(null);
  const models = useRemoteStartModels();
  // Provider limits this Mac already knows (row 3163): read from the agents when Main asks, never from a provider.
  const { orvletAgentService } = useServices();
  const [limits, setLimits] = useState<RemoteProviderLimit[]>([]);
  const limitSources = useMemo(() => {
    const sources = new Map<string, { workspacePath: string; workspaceIdentity?: string; sessionId: string }>();
    for (const entry of entries.values()) {
      const key = `${entry.workspaceIdentity?.trim() || entry.workspacePath}`;
      if (!sources.has(key)) {
        sources.set(key, {
          workspacePath: entry.workspacePath,
          ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
          sessionId: entry.taskId,
        });
      }
    }
    return [...sources.values()].slice(0, 5);
  }, [entries]);
  const limitSourceKey = limitSources.map((source) => `${source.workspaceIdentity?.trim() || source.workspacePath}`).join("\u0000");
  useEffect(() => {
    const read = orvletAgentService.readProviderRateLimits;
    if (typeof read !== "function") return undefined;
    let cancelled = false;
    void (async () => {
      const snapshots: ProviderRateLimitSnapshot[] = [];
      for (const source of limitSources) {
        try {
          snapshots.push(...(await read.call(orvletAgentService, source)).providers);
        } catch (error) {
          logger.warn("[remote-control] provider limits could not be read", error);
        }
      }
      if (!cancelled) setLimits(buildRemoteProviderLimits(snapshots));
    })();
    return () => {
      cancelled = true;
    };
    // The sources are read when Main asks again or the set of workspaces changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [limitsRefresh, limitSourceKey, orvletAgentService]);
  const startTargets = useMemo(() => buildRemoteStartTargets(projects, allowed), [allowed, projects]);
  // Every open project, so Main asks this window for an artifact shared from it
  // (specs/remote-control-shared-artifacts-row1364.md).
  const openWorkspaces = useMemo(() => {
    const targets: RemoteStartTarget[] = [];
    for (const project of projects) {
      if (project.isNoProject) continue;
      const target = remoteStartTargetOf(project);
      if (!targets.some((existing) => sameRemoteStartTarget(existing, target))) targets.push(target);
    }
    return targets.slice(0, 50);
  }, [projects]);

  useEffect(() => {
    const publishTasks = platform?.publishRemoteControlTasks;
    if (!publishTasks) return;
    const timer = setTimeout(() => {
      const list = { tasks: buildRemoteTaskList(groups, untitled), startTargets, models, openWorkspaces, limits, peerThreads: buildPeerReadOnlyThreadList(groups, untitled) };
      const serialized = JSON.stringify(list);
      if (serialized === lastSentRef.current) return;
      lastSentRef.current = serialized;
      publishTasks(list);
    }, PUBLISH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [groups, limits, models, openWorkspaces, platform, startTargets, untitled]);


  const publishDetail = platform?.publishRemoteControlTaskDetail;
  useEffect(() => {
    // A watched task this window no longer lists cannot be read here.
    for (const taskId of watchedTaskIds) if (!entries.has(taskId)) publishDetail?.({ taskId, detail: null });
  }, [entries, publishDetail, watchedTaskIds]);

  useEffect(() => {
    for (const action of actions) {
      if (!entries.has(action.taskId)) onActionDone(action, { outcome: "failed", message: "This task is not open on your Mac." });
    }
  }, [actions, entries, onActionDone]);

  return (
    <>
      <RemotePhoneOps />
      {publishDetail
        ? watchedTaskIds.map((taskId) => {
            const entry = entries.get(taskId);
            return entry ? (
              <V4PaneConversationProvider key={`watch:${taskId}`} scope={scopeOf(entry)}>
                <RemoteTaskWatcher taskId={taskId} title={entry.title || untitled} format={format} publish={publishDetail} />
              </V4PaneConversationProvider>
            ) : null;
          })
        : null}
      {actions.map((action) => {
        const entry = entries.get(action.taskId);
        return entry ? (
          <V4PaneConversationProvider key={`action:${action.actionId}`} scope={scopeOf(entry)}>
            <RemoteActionWorker action={action} onDone={(result) => onActionDone(action, result)} />
          </V4PaneConversationProvider>
        ) : null;
      })}
      <RemoteStarts starts={starts} allowed={allowed} projects={projects} models={models} onStartDone={onStartDone} />
      <RemoteArtifactRequests requests={artifactRequests} projects={projects} onDone={onArtifactDone} />
    </>
  );
}

function sendersFromActivity(state: RemoteControlState) {
  return state.activity.flatMap((entry) =>
    (entry.action === "reply" || entry.action === "start") && entry.commandId
      ? [{ commandId: entry.commandId, device: entry.device, ...(entry.action === "start" ? { started: true } : {}) }]
      : [],
  );
}

function allowedFrom(state: RemoteControlState): RemoteStartTarget[] {
  return (state.startProjects ?? []).map(({ workspace, remote }) => ({ workspace, remote }));
}

export function RemoteControlHost() {
  const platform = useOptionalPlatform();
  const [active, setActive] = useState(false);
  const [watchedTaskIds, setWatchedTaskIds] = useState<string[]>([]);
  const [limitsRefresh, setLimitsRefresh] = useState(0);
  const [actions, setActions] = useState<RemoteControlAction[]>([]);
  const [starts, setStarts] = useState<RemoteControlStart[]>([]);
  const [allowed, setAllowed] = useState<RemoteStartTarget[]>([]);
  const [artifactRequests, setArtifactRequests] = useState<RemoteControlArtifactRequest[]>([]);
  const activeRef = useRef(active);
  activeRef.current = active;

  useEffect(() => {
    if (!platform?.getRemoteControlState) return;
    let disposed = false;
    void platform
      .getRemoteControlState()
      .then((state) => {
        if (disposed) return;
        setActive(state.running);
        setAllowed(allowedFrom(state));
        setRemoteMessageSenders(sendersFromActivity(state));
      })
      .catch((error: unknown) => logger.warn("[remote-control] state read failed", error));
    const disposers = [
      platform.onRemoteControlStateChanged?.((state) => {
        setActive(state.running);
        setAllowed((current) => {
          const next = allowedFrom(state);
          return JSON.stringify(next) === JSON.stringify(current) ? current : next;
        });
        setRemoteMessageSenders(sendersFromActivity(state));
      }),
      platform.onRemoteControlWindowState?.((state) => {
        setActive(state.active);
        setWatchedTaskIds(state.watchedTaskIds);
        setLimitsRefresh(state.limitsRefresh ?? 0);
        setRemoteMessageSenders(state.sentMessages);
      }),
      platform.onRemoteControlAction?.((action) => {
        if (!activeRef.current) {
          platform.reportRemoteControlActionResult?.({ actionId: action.actionId, outcome: "failed" });
          return;
        }
        setActions((current) => [...current, action]);
      }),
      platform.onRemoteControlArtifactRequest?.((request) => {
        if (!activeRef.current) {
          platform.reportRemoteControlArtifactResult?.({ requestId: request.requestId, outcome: "failed" });
          return;
        }
        setArtifactRequests((current) => (current.some((item) => item.requestId === request.requestId) ? current : [...current, request]));
      }),
      platform.onRemoteControlStart?.((start) => {
        if (!activeRef.current) {
          platform.reportRemoteControlStartResult?.({ startId: start.startId, outcome: "failed" });
          return;
        }
        setStarts((current) => [...current, start]);
      }),
    ];
    return () => {
      disposed = true;
      for (const dispose of disposers) dispose?.();
    };
  }, [platform]);

  const onActionDone = useMemo(
    () => (action: RemoteControlAction, result: Omit<RemoteControlActionResult, "actionId">) => {
      platform?.reportRemoteControlActionResult?.({ actionId: action.actionId, ...result });
      setActions((current) => current.filter((item) => item.actionId !== action.actionId));
    },
    [platform],
  );

  const onStartDone = useMemo(
    () => (start: RemoteControlStart, result: StartOutcome) => {
      platform?.reportRemoteControlStartResult?.({ startId: start.startId, ...result });
      setStarts((current) => current.filter((item) => item.startId !== start.startId));
    },
    [platform],
  );

  const onArtifactDone = useMemo(
    () => (request: RemoteControlArtifactRequest, result: ArtifactOutcome) => {
      platform?.reportRemoteControlArtifactResult?.({ requestId: request.requestId, ...result });
      setArtifactRequests((current) => current.filter((item) => item.requestId !== request.requestId));
    },
    [platform],
  );

  useEffect(() => {
    if (!active) {
      setWatchedTaskIds([]);
      setStarts([]);
      setArtifactRequests([]);
    }
  }, [active]);

  if (!active) return null;
  return (
    <ActiveRemoteControl
      limitsRefresh={limitsRefresh}
      watchedTaskIds={watchedTaskIds}
      actions={actions}
      onActionDone={onActionDone}
      allowed={allowed}
      starts={starts}
      onStartDone={onStartDone}
      artifactRequests={artifactRequests}
      onArtifactDone={onArtifactDone}
    />
  );
}
