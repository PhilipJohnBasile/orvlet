// The window's side of messaging channels (specs/messaging-channels.md, "Ownership"). Main relays
// requests from allowed chat senders; this window carries them out with what it holds: it starts a
// task with the same createSession command the composer sends (Ask before changes), sends a
// follow-up or answers an approval through a conversation lease after re-validating against the
// live snapshot, and reports the watched tasks' bounded projection. Mounted once per main window;
// renders nothing visible.
import { useEffect, useMemo, useRef, useState } from "react";
import {
  messagingChannelsError,
  messagingChannelsParamsSchemas,
  type MessagingChannelsError,
  type MessagingChannelsTaskReport,
  type MessagingChannelsWindowRequest,
} from "@orvlet/shared";
import type { AgentManagerEntry, AgentManagerProjectInput } from "@/agent-manager/agentManagerModel.js";
import { useAgentManagerData, useAgentManagerProjects } from "@/agent-manager/useAgentManagerData.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { findMcpBridgeProject, workspaceKeyOf } from "@/mcp-bridge/mcpBridgeProjection.js";
import { channelStartInput, decideChannelAnswer, decideChannelFollowUp, type ChannelTaskInput } from "@/messaging-channels/messagingChannelsProjection.js";
import { useRemoteStartModels } from "@/remote-control/RemoteStartWorkers.js";
import { projectRemoteTaskDetail, type RemoteFormat } from "@/remote-control/remoteControlProjection.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import { useV4Conversation, V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";

const SNAPSHOT_TIMEOUT_MS = 15_000;
const DETAIL_THROTTLE_MS = 250;

type Outcome = { ok: true; result: unknown } | { ok: false; error: MessagingChannelsError };
type Respond = (outcome: Outcome) => void;

function entryScope(entry: AgentManagerEntry) {
  return {
    workspacePath: entry.workspacePath,
    ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
    ...(entry.remoteSessionId ? { remoteSessionId: entry.remoteSessionId } : {}),
  };
}

function projectScope(project: AgentManagerProjectInput) {
  return {
    workspacePath: project.workspacePath,
    ...(project.workspaceIdentity?.trim() ? { workspaceIdentity: project.workspaceIdentity } : {}),
    ...(project.endpointKey ? { remoteSessionId: project.endpointKey } : {}),
  };
}

function sendAndReport(
  sendCommand: ReturnType<typeof useV4Conversation>["sendCommand"],
  envelope: ReturnType<typeof createCommandEnvelope>,
  onAccepted: () => Outcome,
  respond: Respond,
): void {
  pendingCommandRegistry.record(envelope);
  void sendCommand(envelope)
    .then((ack) => {
      pendingCommandRegistry.applyAck(envelope, ack);
      if (ack.status === "accepted" || ack.status === "duplicate" || ack.status === "noop") {
        respond(onAccepted());
        return;
      }
      logger.warn("[messaging-channels] command rejected", { type: envelope.type, status: ack.status, reasonCode: ack.reasonCode });
      respond({ ok: false, error: messagingChannelsError("refused", "Orvlet could not do that now.") });
    })
    .catch((error: unknown) => {
      logger.warn("[messaging-channels] command failed", { type: envelope.type, error });
      respond({ ok: false, error: messagingChannelsError("unavailable", "Orvlet could not do that now.") });
    });
}

function TaskStartWorker({ workspace, firstInput, respond }: { workspace: string; firstInput: ChannelTaskInput; respond: Respond }) {
  const { sendCommand } = useV4Conversation();
  const respondRef = useRef(respond);
  respondRef.current = respond;
  const sentRef = useRef(false);

  useEffect(() => {
    if (sentRef.current) return;
    sentRef.current = true;
    const envelope = createCommandEnvelope({
      type: "createSession",
      sessionId: null,
      // Relayed from outside this Mac's own window: a remote-bridge turn (row #3453).
      payload: { workspaceId: workspace, firstInput: { ...firstInput, turnOrigin: "remote-bridge" } },
    });
    pendingCommandRegistry.record(envelope);
    void sendCommand(envelope)
      .then((ack) => {
        pendingCommandRegistry.applyAck(envelope, ack);
        if (ack.status === "accepted" && ack.result?.type === "createSession") {
          respondRef.current({ ok: true, result: { taskId: ack.result.sessionId } });
          return;
        }
        logger.warn("[messaging-channels] createSession rejected", { status: ack.status, reasonCode: ack.reasonCode });
        respondRef.current({
          ok: false,
          error: messagingChannelsError("refused", "Orvlet could not start the task (check the project's default model)."),
        });
      })
      .catch((error: unknown) => {
        logger.warn("[messaging-channels] createSession failed", { error });
        respondRef.current({ ok: false, error: messagingChannelsError("unavailable", "Orvlet could not start the task.") });
      });
  }, [firstInput, sendCommand, workspace]);

  return null;
}

/** A follow-up or an approval answer, decided against the task's live snapshot. */
function TaskActionWorker({ request, taskId, respond }: { request: MessagingChannelsWindowRequest; taskId: string; respond: Respond }) {
  const { layer, sendCommand } = useV4Conversation();
  const respondRef = useRef(respond);
  respondRef.current = respond;

  useEffect(() => {
    const lease = layer.acquire(taskId);
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    const finish: Respond = (outcome) => {
      if (settled) return;
      settled = true;
      respondRef.current(outcome);
    };
    const timer = setTimeout(
      () => finish({ ok: false, error: messagingChannelsError("unavailable", "The task could not be read in Orvlet.") }),
      SNAPSHOT_TIMEOUT_MS,
    );
    const handleSnapshot = () => {
      const snapshot = lease.store.getState().snapshot;
      if (settled || !snapshot || snapshot.sessionId !== taskId) return;
      clearTimeout(timer);
      unsubscribe?.();
      unsubscribe = null;
      if (request.method === "task.send") {
        const params = messagingChannelsParamsSchemas["task.send"].parse(request.params);
        const decision = decideChannelFollowUp(snapshot, params.text, params.planEnabled === true);
        if (decision.kind !== "send") {
          finish({ ok: false, error: messagingChannelsError(decision.kind === "busy" ? "busy" : "refused", decision.message) });
          return;
        }
        // A chat message is a remote-bridge turn (specs/dec-2026-audit-council-upgrades.md, "Remote entry points").
        const envelope = createCommandEnvelope({ type: "sendText", sessionId: taskId, payload: { ...decision.input, turnOrigin: "remote-bridge" } });
        sendAndReport(sendCommand, envelope, () => ({ ok: true, result: { baselineItemId: decision.baselineItemId } }), finish);
        return;
      }
      const params = messagingChannelsParamsSchemas["task.answer"].parse(request.params);
      const decision = decideChannelAnswer(params.action, params.interactionId, snapshot);
      if (decision.kind === "refused" || decision.kind === "stale") {
        finish({ ok: true, result: { outcome: decision.kind, message: decision.message } });
        return;
      }
      if (decision.kind !== "resolveInteraction") {
        finish({ ok: true, result: { outcome: "refused", message: "That is not possible from a chat." } });
        return;
      }
      const envelope = createCommandEnvelope({
        type: "resolveInteraction",
        sessionId: taskId,
        payload: { interactionId: decision.interactionId, answer: decision.answer },
      });
      sendAndReport(sendCommand, envelope, () => ({ ok: true, result: { outcome: "done" } }), (outcome) =>
        finish(outcome.ok ? outcome : { ok: true, result: { outcome: "failed", message: outcome.error.message } }),
      );
    };
    unsubscribe = lease.store.subscribe(handleSnapshot);
    handleSnapshot();
    return () => {
      clearTimeout(timer);
      unsubscribe?.();
      lease.release();
    };
  }, [layer, request, sendCommand, taskId]);

  return null;
}

/** Publishes a task's projection to the channels (exported for tests). */
export function TaskWatcher({
  taskId,
  title,
  format,
  publish,
}: {
  taskId: string;
  title: string;
  format: RemoteFormat;
  publish: (report: MessagingChannelsTaskReport) => void;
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
      const detail = projectRemoteTaskDetail(snapshot, latest.current.title, latest.current.format);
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
    return () => {
      if (timer !== null) clearTimeout(timer);
      unsubscribe();
      lease.release();
    };
  }, [layer, taskId]);

  return null;
}

function ActiveChannels({
  requests,
  watchedTaskIds,
  onDone,
}: {
  requests: readonly MessagingChannelsWindowRequest[];
  watchedTaskIds: readonly string[];
  onDone: (request: MessagingChannelsWindowRequest, outcome: Outcome) => void;
}) {
  const platform = useOptionalPlatform();
  const { intl } = useOrvletIntl();
  const format = useMemo<RemoteFormat>(() => (descriptor, values) => intl.formatMessage(descriptor, values), [intl]);
  const projects = useAgentManagerProjects(intl.formatMessage({ id: "workspaceSidebar.conversationsSection" }));
  const { groups } = useAgentManagerData(projects);
  const untitled = intl.formatMessage({ id: "agentManager.untitled" });
  const entries = useMemo(() => {
    const byTask = new Map<string, AgentManagerEntry>();
    for (const group of groups) for (const entry of group.entries) if (!byTask.has(entry.taskId)) byTask.set(entry.taskId, entry);
    return byTask;
  }, [groups]);
  const answered = useRef(new Set<string>());
  const models = useRemoteStartModels();
  // A chat's model choice (row 1620) must be one this Mac's enabled providers offer.
  const startInputs = useMemo(() => {
    const inputs = new Map<string, ChannelTaskInput | "waiting" | "unavailable">();
    for (const request of requests) {
      if (request.method !== "task.start") continue;
      const params = messagingChannelsParamsSchemas["task.start"].safeParse(request.params);
      if (!params.success) continue;
      const wanted = params.data.model;
      if (wanted && models.length === 0) {
        inputs.set(request.requestId, "waiting");
        continue;
      }
      const chosen = wanted ? models.find((model) => model.provider === wanted.provider && model.model === wanted.model) : undefined;
      if (wanted && !chosen) {
        inputs.set(request.requestId, "unavailable");
        continue;
      }
      inputs.set(
        request.requestId,
        channelStartInput(params.data.text, {
          planEnabled: params.data.planEnabled === true,
          ...(chosen ? { model: { provider: chosen.provider, model: chosen.model, ...(chosen.reasoningLevel ? { reasoningLevel: chosen.reasoningLevel } : {}) } } : {}),
        }),
      );
    }
    return inputs;
  }, [models, requests]);

  // Requests this window cannot carry out are answered at once so Main asks the next window.
  useEffect(() => {
    for (const request of requests) {
      if (answered.current.has(request.requestId)) continue;
      const fail = (error: MessagingChannelsError) => {
        answered.current.add(request.requestId);
        onDone(request, { ok: false, error });
      };
      if (request.method === "task.start") {
        const params = messagingChannelsParamsSchemas["task.start"].safeParse(request.params);
        if (!params.success) fail(messagingChannelsError("invalid_params", "Invalid parameters."));
        else if (!findMcpBridgeProject(projects, params.data.workspace)) fail(messagingChannelsError("not_found", "The project is not open here."));
        else if (startInputs.get(request.requestId) === "unavailable") fail(messagingChannelsError("refused", "That model is not available on your Mac."));
      } else if (request.method === "task.link") {
        // A chat joins an existing task (specs/channel-context-link.row1373.md): only the exact live
        // task of the exact workspace key confirms; a matching path alone never does.
        const params = messagingChannelsParamsSchemas["task.link"].safeParse(request.params);
        const entry = params.success ? entries.get(params.data.taskId) : undefined;
        if (!params.success) fail(messagingChannelsError("invalid_params", "Invalid parameters."));
        else if (!entry || (entry.workspaceIdentity?.trim() || entry.workspacePath) !== params.data.workspace) {
          fail(messagingChannelsError("not_found", "This window does not have the task."));
        } else {
          answered.current.add(request.requestId);
          onDone(request, { ok: true, result: { taskId: entry.taskId } });
        }
      } else {
        const params = messagingChannelsParamsSchemas[request.method].safeParse(request.params);
        if (!params.success) fail(messagingChannelsError("invalid_params", "Invalid parameters."));
        else if (!entries.has(params.data.taskId)) fail(messagingChannelsError("not_found", "This window does not have the task."));
      }
    }
  }, [entries, onDone, projects, requests, startInputs]);

  const publish = platform?.reportMessagingChannelsTask;
  return (
    <>
      {publish
        ? watchedTaskIds.map((taskId) => {
            const entry = entries.get(taskId);
            return entry ? (
              <V4PaneConversationProvider key={`watch:${taskId}`} scope={entryScope(entry)}>
                <TaskWatcher taskId={taskId} title={entry.title || untitled} format={format} publish={publish} />
              </V4PaneConversationProvider>
            ) : null;
          })
        : null}
      {requests.map((request) => {
        if (answered.current.has(request.requestId)) return null;
        const respond: Respond = (outcome) => {
          if (answered.current.has(request.requestId)) return;
          answered.current.add(request.requestId);
          onDone(request, outcome);
        };
        if (request.method === "task.start") {
          const params = messagingChannelsParamsSchemas["task.start"].safeParse(request.params);
          const project = params.success ? findMcpBridgeProject(projects, params.data.workspace) : undefined;
          const firstInput = startInputs.get(request.requestId);
          if (!params.success || !project || !firstInput || typeof firstInput === "string") return null;
          return (
            <V4PaneConversationProvider key={request.requestId} scope={projectScope(project)}>
              <TaskStartWorker workspace={workspaceKeyOf(project)} firstInput={firstInput} respond={respond} />
            </V4PaneConversationProvider>
          );
        }
        if (request.method === "task.link") return null;
        const params = messagingChannelsParamsSchemas[request.method].safeParse(request.params);
        const entry = params.success ? entries.get(params.data.taskId) : undefined;
        if (!params.success || !entry) return null;
        return (
          <V4PaneConversationProvider key={request.requestId} scope={entryScope(entry)}>
            <TaskActionWorker request={request} taskId={entry.taskId} respond={respond} />
          </V4PaneConversationProvider>
        );
      })}
    </>
  );
}

export function MessagingChannelsHost() {
  const platform = useOptionalPlatform();
  const [requests, setRequests] = useState<MessagingChannelsWindowRequest[]>([]);
  const [watchedTaskIds, setWatchedTaskIds] = useState<string[]>([]);
  const [active, setActive] = useState(false);

  useEffect(() => {
    if (!platform?.onMessagingChannelsRequest) return;
    const disposers = [
      platform.onMessagingChannelsRequest((request) => setRequests((current) => [...current, request])),
      platform.onMessagingChannelsWindowState?.((state) => {
        setActive(state.active);
        setWatchedTaskIds(state.active ? state.watchedTaskIds : []);
      }),
    ];
    platform.reportMessagingChannelsHostReady?.();
    return () => {
      for (const dispose of disposers) dispose?.();
    };
  }, [platform]);

  const onDone = useMemo(
    () => (request: MessagingChannelsWindowRequest, outcome: Outcome) => {
      platform?.respondMessagingChannelsRequest?.({ requestId: request.requestId, ...outcome });
      setRequests((current) => current.filter((item) => item.requestId !== request.requestId));
    },
    [platform],
  );

  // Mounted while a channel is on, so the window's projects and tasks are loaded before a request.
  if (!active && requests.length === 0) return null;
  return <ActiveChannels requests={requests} watchedTaskIds={watchedTaskIds} onDone={onDone} />;
}
