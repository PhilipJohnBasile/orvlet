// Carries out the task commands of voice mode (ledger row 1891; specs/voice-conversation.md,
// "Coordinate other tasks"): start a new task, check a task's status, steer a running task. It reuses
// what the messaging channels use in this window (specs/messaging-channels.md): the Agent Manager's
// task list to find a task by name, the `createSession` command the composer sends (Ask before
// changes), and a conversation lease on the named task for a follow-up through the same `sendText`
// command. The hook returns `run(command)` for the voice mode and a `host` node to render once.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import type { AgentManagerEntry, AgentManagerProjectInput } from "@/agent-manager/agentManagerModel.js";
import { useAgentManagerData, useAgentManagerProjects } from "@/agent-manager/useAgentManagerData.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  describeRunningTasksForSpeech,
  describeTaskStatusForSpeech,
  resolveVoiceTaskTarget,
  type VoiceTaskCommand,
} from "@/lib/voiceTaskCommands.js";
import { logger } from "@/logger.js";
import { findMcpBridgeProject, workspaceKeyOf } from "@/mcp-bridge/mcpBridgeProjection.js";
import { channelStartInput } from "@/messaging-channels/messagingChannelsProjection.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import { useV4Conversation, V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";

export interface VoiceTaskCommandResult {
  /** What voice mode says back. */
  spoken: string;
  ok: boolean;
  /** The task the command acted on, when there is one. */
  taskId?: string;
}

const SNAPSHOT_TIMEOUT_MS = 15_000;

/** What a follow-up to a task does, from its live snapshot (pure; exported for tests). */
export type VoiceSteerDecision =
  | { kind: "send"; delivery: "guide" | "default" }
  | { kind: "refused"; message: string };

export function decideVoiceSteer(snapshot: ConversationSnapshot): VoiceSteerDecision {
  if (snapshot.pendingInteractions.length > 0) {
    return { kind: "refused", message: "That task is waiting for your approval. Answer it first." };
  }
  // A running task takes the message as guidance for its current turn; a settled one starts a turn.
  return { kind: "send", delivery: snapshot.control.canStop ? "guide" : "default" };
}

export interface PendingRequest {
  id: number;
  work:
    | { kind: "start"; project: AgentManagerProjectInput; prompt: string }
    | { kind: "steer"; entry: AgentManagerEntry; message: string };
  settle: (result: VoiceTaskCommandResult) => void;
}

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

export function StartWorker({ request, project }: { request: PendingRequest; project: AgentManagerProjectInput }) {
  const { sendCommand } = useV4Conversation();
  const sentRef = useRef(false);
  useEffect(() => {
    if (sentRef.current || request.work.kind !== "start") return;
    sentRef.current = true;
    // Always Ask before changes, like a task started from a chat (specs/messaging-channels.md).
    const envelope = createCommandEnvelope({
      type: "createSession",
      sessionId: null,
      payload: { workspaceId: workspaceKeyOf(project), firstInput: channelStartInput(request.work.prompt, {}) },
    });
    pendingCommandRegistry.record(envelope);
    void sendCommand(envelope)
      .then((ack) => {
        pendingCommandRegistry.applyAck(envelope, ack);
        if (ack.status === "accepted" && ack.result?.type === "createSession") {
          request.settle({ ok: true, spoken: "Started a new task.", taskId: ack.result.sessionId });
          return;
        }
        logger.warn("[voice-tasks] createSession rejected", { status: ack.status, reasonCode: ack.reasonCode });
        request.settle({ ok: false, spoken: "I couldn't start the task. Check the project's default model." });
      })
      .catch((error: unknown) => {
        logger.warn("[voice-tasks] createSession failed", { error });
        request.settle({ ok: false, spoken: "I couldn't start the task." });
      });
  }, [project, request, sendCommand]);
  return null;
}

export function SteerWorker({ request, entry }: { request: PendingRequest; entry: AgentManagerEntry }) {
  const { layer, sendCommand } = useV4Conversation();
  useEffect(() => {
    if (request.work.kind !== "steer") return;
    const message = request.work.message;
    const lease = layer.acquire(entry.taskId);
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    const finish = (result: VoiceTaskCommandResult) => {
      if (settled) return;
      settled = true;
      request.settle(result);
    };
    const timer = setTimeout(() => finish({ ok: false, spoken: "I couldn't reach that task." }), SNAPSHOT_TIMEOUT_MS);
    const onSnapshot = () => {
      const snapshot = lease.store.getState().snapshot;
      if (settled || !snapshot || snapshot.sessionId !== entry.taskId) return;
      clearTimeout(timer);
      unsubscribe?.();
      unsubscribe = null;
      const decision = decideVoiceSteer(snapshot);
      if (decision.kind === "refused") {
        finish({ ok: false, spoken: decision.message, taskId: entry.taskId });
        return;
      }
      const envelope = createCommandEnvelope({
        type: "sendText",
        sessionId: entry.taskId,
        // The task keeps its own mode and model: only the text (and how it is delivered) is sent.
        payload: { text: message, ...(decision.delivery === "guide" ? { requestedDelivery: "guide" as const } : {}) },
      });
      pendingCommandRegistry.record(envelope);
      void sendCommand(envelope)
        .then((ack) => {
          pendingCommandRegistry.applyAck(envelope, ack);
          if (ack.status === "accepted" || ack.status === "duplicate" || ack.status === "noop") {
            finish({ ok: true, spoken: `Told ${entry.title.trim() || "that task"}.`, taskId: entry.taskId });
            return;
          }
          logger.warn("[voice-tasks] sendText rejected", { status: ack.status, reasonCode: ack.reasonCode });
          finish({ ok: false, spoken: "That task couldn't take the message now.", taskId: entry.taskId });
        })
        .catch((error: unknown) => {
          logger.warn("[voice-tasks] sendText failed", { error });
          finish({ ok: false, spoken: "That task couldn't take the message now.", taskId: entry.taskId });
        });
    };
    unsubscribe = lease.store.subscribe(onSnapshot);
    onSnapshot();
    return () => {
      clearTimeout(timer);
      unsubscribe?.();
      lease.release();
    };
  }, [entry, layer, request, sendCommand]);
  return null;
}

export interface VoiceTaskRunnerApi {
  run(command: VoiceTaskCommand): Promise<VoiceTaskCommandResult>;
}

const UNAVAILABLE: VoiceTaskCommandResult = { ok: false, spoken: "I can't coordinate tasks right now." };

/**
 * The voice mode's `runTaskCommand` and the node to render once. The task list and the project
 * lookups behind the commands are only subscribed to while voice mode is on (`active`), so a pane
 * that never uses voice pays nothing for them.
 */
export function useVoiceTaskCommands(target: {
  taskId: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
}): {
  run: (command: VoiceTaskCommand) => Promise<VoiceTaskCommandResult>;
  host: (active: boolean) => ReactNode;
} {
  const apiRef = useRef<VoiceTaskRunnerApi | null>(null);
  const run = useCallback((command: VoiceTaskCommand) => (apiRef.current ? apiRef.current.run(command) : Promise.resolve(UNAVAILABLE)), []);
  const host = useCallback(
    (active: boolean) => (active ? <ActiveVoiceTaskCommands target={target} apiRef={apiRef} /> : null),
    [target],
  );
  return { run, host };
}

function ActiveVoiceTaskCommands({
  target,
  apiRef,
}: {
  target: { taskId: string | null; workspacePath: string; workspaceIdentity?: string };
  apiRef: { current: VoiceTaskRunnerApi | null };
}) {
  const { intl } = useOrvletIntl();
  const projects = useAgentManagerProjects(intl.formatMessage({ id: "workspaceSidebar.conversationsSection" }));
  const { groups } = useAgentManagerData(projects);
  const entries = useMemo(() => {
    const byTask = new Map<string, AgentManagerEntry>();
    for (const group of groups) for (const entry of group.entries) if (!byTask.has(entry.taskId)) byTask.set(entry.taskId, entry);
    return [...byTask.values()];
  }, [groups]);
  const latest = useRef({ entries, projects, target });
  latest.current = { entries, projects, target };
  const [requests, setRequests] = useState<PendingRequest[]>([]);
  const nextId = useRef(1);

  const enqueue = useCallback(
    (work: PendingRequest["work"]): Promise<VoiceTaskCommandResult> =>
      new Promise((resolve) => {
        const id = nextId.current++;
        const settle = (result: VoiceTaskCommandResult) => {
          setRequests((current) => current.filter((item) => item.id !== id));
          resolve(result);
        };
        setRequests((current) => [...current, { id, work, settle }]);
      }),
    [],
  );

  useEffect(() => {
    apiRef.current = {
      async run(command) {
        const { entries: currentEntries, projects: currentProjects, target: current } = latest.current;
        return runVoiceTaskCommand(command, {
          entries: currentEntries,
          projects: currentProjects,
          target: current,
          startTask: (project, prompt) => enqueue({ kind: "start", project, prompt }),
          steerTask: (entry, message) => enqueue({ kind: "steer", entry, message }),
        });
      },
    };
    return () => {
      apiRef.current = null;
    };
  }, [apiRef, enqueue]);

  return (
    <>
      {requests.map((request) =>
        request.work.kind === "start" ? (
          <V4PaneConversationProvider key={request.id} scope={projectScope(request.work.project)}>
            <StartWorker request={request} project={request.work.project} />
          </V4PaneConversationProvider>
        ) : (
          <V4PaneConversationProvider key={request.id} scope={entryScope(request.work.entry)}>
            <SteerWorker request={request} entry={request.work.entry} />
          </V4PaneConversationProvider>
        ),
      )}
    </>
  );
}

/** Decides what a parsed command does against the window's tasks (pure apart from the two callbacks; exported for tests). */
export async function runVoiceTaskCommand(
  command: VoiceTaskCommand,
  context: {
    entries: readonly AgentManagerEntry[];
    projects: readonly AgentManagerProjectInput[];
    target: { taskId: string | null; workspacePath: string; workspaceIdentity?: string };
    startTask(project: AgentManagerProjectInput, prompt: string): Promise<VoiceTaskCommandResult>;
    steerTask(entry: AgentManagerEntry, message: string): Promise<VoiceTaskCommandResult>;
  },
): Promise<VoiceTaskCommandResult> {
  if (command.kind === "start") {
    const project = findMcpBridgeProject(context.projects, workspaceKeyOf(context.target));
    if (!project) return { ok: false, spoken: "I couldn't find this project to start the task in." };
    return context.startTask(project, command.prompt);
  }
  if (command.kind === "status" && command.target === null) {
    return { ok: true, spoken: describeRunningTasksForSpeech(context.entries) };
  }
  const named = command.kind === "status" ? command.target! : command.target;
  const resolution = resolveVoiceTaskTarget(named, context.entries, context.target.taskId);
  if (resolution.kind === "none") return { ok: false, spoken: `I couldn't find a task called ${named}.` };
  if (resolution.kind === "ambiguous") {
    const names = resolution.options.map((option) => option.title.trim() || "an untitled task");
    return { ok: false, spoken: `Which task do you mean: ${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}?` };
  }
  const entry = context.entries.find((candidate) => candidate.taskId === resolution.task.taskId)!;
  if (command.kind === "status") return { ok: true, spoken: describeTaskStatusForSpeech(entry), taskId: entry.taskId };
  return context.steerTask(entry, command.message);
}
