// The main window's side of the Quick Entry panel conversation (specs/desktop-windows.md, section 3).
// It starts the task with the same createSession command the composer sends (Ask before changes, no
// plan mode, the project's default model), watches it through a conversation lease and reports its
// bounded projection to Main, and sends follow-ups only after re-validating them against the live
// snapshot like a chat follow-up. Mounted once per main window; renders nothing visible.
import { useEffect, useMemo, useRef, useState } from "react";
import type { QuickEntryConversationReport, QuickEntryImage, QuickEntryPreset } from "@orvlet/shared";
import type { AgentManagerProjectInput } from "@/agent-manager/agentManagerModel.js";
import { useAgentManagerProjects } from "@/agent-manager/useAgentManagerData.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { workspaceKeyOf } from "@/mcp-bridge/mcpBridgeProjection.js";
import { channelTaskInput, decideChannelFollowUp } from "@/messaging-channels/messagingChannelsProjection.js";
import { projectRemoteTaskDetail, type RemoteFormat } from "@/remote-control/remoteControlProjection.js";
import { uploadComposerAttachment } from "@/v4/composer/attachmentUpload.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import { useV4Conversation, V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";
import {
  onQuickEntryConversationRequest,
  type QuickEntryConversationRequest,
  type QuickEntryWorkspaceScope,
} from "./quickEntryConversationRequests.js";

const DETAIL_THROTTLE_MS = 250;
const SNAPSHOT_TIMEOUT_MS = 15_000;

type Report = (report: QuickEntryConversationReport) => void;

interface Scope {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

function projectScope(project: AgentManagerProjectInput): Scope {
  return {
    workspacePath: project.workspacePath,
    ...(project.workspaceIdentity?.trim() ? { workspaceIdentity: project.workspaceIdentity } : {}),
    ...(project.endpointKey ? { remoteSessionId: project.endpointKey } : {}),
  };
}

/**
 * The project an `ask` starts in: the named workspace when it is open here, else "No project".
 * Never another open project (specs/desktop-windows.md, section 3). Pure.
 */
export function quickEntryProject(
  projects: readonly AgentManagerProjectInput[],
  workspace: QuickEntryWorkspaceScope | null,
): AgentManagerProjectInput | undefined {
  const key = workspace ? workspaceKeyOf(workspace) : undefined;
  return (
    (key ? projects.find((project) => workspaceKeyOf(project) === key) : undefined) ??
    projects.find((project) => project.isNoProject)
  );
}

/** What the panel says when neither the project nor "No project" is open here. */
export const QUICK_ENTRY_NO_PROJECT_ERROR = "Open the project in Orvlet first.";

function StartWorker({ conversationId, workspace, text, preset, image, report, onStarted }: {
  conversationId: string;
  workspace: string;
  text: string;
  preset?: QuickEntryPreset;
  image?: QuickEntryImage;
  report: Report;
  onStarted: (taskId: string) => void;
}) {
  const { sendCommand, attachmentPut } = useV4Conversation();
  const latest = useRef({ report, onStarted });
  latest.current = { report, onStarted };
  const sent = useRef(false);
  useEffect(() => {
    if (sent.current) return;
    sent.current = true;
    const fail = (message: string) => latest.current.report({ conversationId, error: message });
    // A `/command` preset fixes the model and the agent profile whose instructions become the task's
    // system prompt (specs/agent-profiles.md, row 2451). The profile is a custom one, so Orvlet
    // resolves it by name and refuses an unknown name instead of starting without the prompt.
    const config = {
      ...(preset?.providerId && preset.modelId
        ? { modelSelection: { providerId: preset.providerId, modelId: preset.modelId } }
        : {}),
    };
    const submit = async () => {
      // An image is uploaded against the task first (the same chunked path a composer attachment
      // uses), so the task exists before it can carry the image (row 2451).
      const envelope = createCommandEnvelope({
        type: "createSession",
        sessionId: null,
        // Ask before changes, no plan mode: the panel never answers approvals.
        payload: {
          workspaceId: workspace,
          ...(image ? {} : { firstInput: channelTaskInput(text) }),
          ...(Object.keys(config).length > 0 ? { config } : {}),
          // The profile is a top-level createSession field: its instructions become the system prompt.
          ...(preset ? { agentProfile: `custom:${preset.profile}` } : {}),
        },
      });
      pendingCommandRegistry.record(envelope);
      const ack = await sendCommand(envelope);
      pendingCommandRegistry.applyAck(envelope, ack);
      if (ack.status !== "accepted" || ack.result?.type !== "createSession") {
        logger.warn("[quick-entry] createSession rejected", { status: ack.status, reasonCode: ack.reasonCode });
        fail(
          preset
            ? `Orvlet could not start “/${preset.command}”. Check its model and agent profile in Settings.`
            : "Orvlet could not start the task. Check the project's default model.",
        );
        return;
      }
      const taskId = ack.result.sessionId;
      latest.current.onStarted(taskId);
      latest.current.report({ conversationId, taskId });
      if (!image) return;
      const attachment = await uploadComposerAttachment(attachmentPut, taskId, {
        kind: "image",
        filename: image.fileName,
        mimeType: image.mime,
        dataBase64: image.dataBase64,
        sizeBytes: Math.floor((image.dataBase64.length * 3) / 4),
      }).catch((error: unknown) => {
        logger.warn("[quick-entry] image upload failed", { error });
        return null;
      });
      if (!attachment) {
        fail("Orvlet could not attach the image; open the task and paste it there.");
        return;
      }
      const send = createCommandEnvelope({
        type: "sendText",
        sessionId: taskId,
        payload: { ...channelTaskInput(text), attachments: [attachment] },
      });
      pendingCommandRegistry.record(send);
      const sentAck = await sendCommand(send);
      pendingCommandRegistry.applyAck(send, sentAck);
      if (sentAck.status !== "accepted" && sentAck.status !== "duplicate") {
        fail("Orvlet started the task but could not send the image.");
      }
    };
    void submit().catch((error: unknown) => {
      logger.warn("[quick-entry] createSession failed", { error });
      fail("Orvlet could not start the task.");
    });
  }, [attachmentPut, conversationId, image, preset, sendCommand, text, workspace]);
  return null;
}

function Watcher({ conversationId, taskId, report }: { conversationId: string; taskId: string; report: Report }) {
  const { layer } = useV4Conversation();
  const { intl } = useOrvletIntl();
  const format = useMemo<RemoteFormat>(() => (descriptor, values) => intl.formatMessage(descriptor, values), [intl]);
  const latest = useRef({ report, format });
  latest.current = { report, format };
  useEffect(() => {
    const lease = layer.acquire(taskId);
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastSent = "";
    const send = () => {
      timer = null;
      const snapshot = lease.store.getState().snapshot;
      if (!snapshot || snapshot.sessionId !== taskId) return;
      // Quick Entry is an Orvlet panel on the Mac itself, so it is the owner's own view.
      const detail = projectRemoteTaskDetail(snapshot, "Quick Entry", latest.current.format, { includePrivateShell: true });
      const serialized = JSON.stringify(detail);
      if (serialized === lastSent) return;
      lastSent = serialized;
      latest.current.report({ conversationId, taskId, detail });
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
  }, [conversationId, layer, taskId]);
  return null;
}

function FollowUpWorker({ conversationId, taskId, text, image, report, done }: {
  conversationId: string;
  taskId: string;
  text: string;
  image?: QuickEntryImage;
  report: Report;
  done: () => void;
}) {
  const { layer, sendCommand, attachmentPut } = useV4Conversation();
  const latest = useRef({ report, done });
  latest.current = { report, done };
  useEffect(() => {
    const lease = layer.acquire(taskId);
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    const finish = (outcome: Omit<QuickEntryConversationReport, "conversationId">) => {
      if (settled) return;
      settled = true;
      latest.current.report({ conversationId, ...outcome });
      latest.current.done();
    };
    const timer = setTimeout(() => finish({ notice: "The task could not be read in Orvlet." }), SNAPSHOT_TIMEOUT_MS);
    const handleSnapshot = () => {
      const snapshot = lease.store.getState().snapshot;
      if (settled || !snapshot || snapshot.sessionId !== taskId) return;
      clearTimeout(timer);
      unsubscribe?.();
      unsubscribe = null;
      const decision = decideChannelFollowUp(snapshot, text);
      if (decision.kind !== "send") {
        finish({ notice: decision.kind === "refused" ? "This task changes files without asking; continue it in Orvlet." : decision.message });
        return;
      }
      const submit = async () => {
        let attachment: Awaited<ReturnType<typeof uploadComposerAttachment>> = null;
        if (image) {
          attachment = await uploadComposerAttachment(attachmentPut, taskId, {
            kind: "image",
            filename: image.fileName,
            mimeType: image.mime,
            dataBase64: image.dataBase64,
            sizeBytes: Math.floor((image.dataBase64.length * 3) / 4),
          }).catch((error: unknown) => {
            logger.warn("[quick-entry] follow-up image upload failed", { error });
            return null;
          });
          if (!attachment) {
            finish({ notice: "Orvlet could not attach the image; open the task and paste it there." });
            return;
          }
        }
        const payload = attachment ? { ...decision.input, attachments: [attachment] } : decision.input;
        const envelope = createCommandEnvelope({ type: "sendText", sessionId: taskId, payload });
        pendingCommandRegistry.record(envelope);
        const ack = await sendCommand(envelope);
        pendingCommandRegistry.applyAck(envelope, ack);
        finish(
          ack.status === "accepted" || ack.status === "duplicate" || ack.status === "noop"
            ? { sent: true }
            : { notice: "Orvlet could not send that now." },
        );
      };
      void submit().catch((error: unknown) => {
        logger.warn("[quick-entry] follow-up failed", { error });
        finish({ notice: "Orvlet could not send that now." });
      });
    };
    unsubscribe = lease.store.subscribe(handleSnapshot);
    handleSnapshot();
    return () => {
      clearTimeout(timer);
      unsubscribe?.();
      lease.release();
    };
  }, [attachmentPut, conversationId, image, layer, sendCommand, taskId, text]);
  return null;
}

type Watched = { conversationId: string; taskId?: string; scope: Scope };

function isWatchedSend(request: Extract<QuickEntryConversationRequest, { kind: "send" }>, watched: Watched | null): boolean {
  return watched?.conversationId === request.conversationId && watched.taskId === request.taskId;
}

export function QuickEntryConversationHost() {
  const platform = useOptionalPlatform();
  const { intl } = useOrvletIntl();
  const projects = useAgentManagerProjects(intl.formatMessage({ id: "workspaceSidebar.conversationsSection" }));
  const [requests, setRequests] = useState<QuickEntryConversationRequest[]>([]);
  const [watched, setWatched] = useState<Watched | null>(null);
  const report = platform?.reportQuickEntryConversation;

  useEffect(
    () =>
      onQuickEntryConversationRequest((request) => {
        if (request.kind === "end") {
          setWatched((current) => (current?.conversationId === request.conversationId ? null : current));
          setRequests((current) => current.filter((item) => item.conversationId !== request.conversationId));
          return;
        }
        setRequests((current) => [...current, request]);
      }),
    [],
  );

  const drop = (requestId: string) => setRequests((current) => current.filter((item) => item.requestId !== requestId));

  // Requests this window cannot carry out are answered at once (never during render).
  useEffect(() => {
    if (!report) return;
    for (const request of requests) {
      if (request.kind === "ask" && !quickEntryProject(projects, request.workspace)) {
        report({ conversationId: request.conversationId, error: QUICK_ENTRY_NO_PROJECT_ERROR });
        drop(request.requestId);
      } else if (request.kind === "send" && !isWatchedSend(request, watched)) {
        report({ conversationId: request.conversationId, notice: "This window no longer shows the task." });
        drop(request.requestId);
      }
    }
  }, [projects, report, requests, watched]);

  if (!report || (requests.length === 0 && !watched)) return null;
  return (
    <>
      {watched?.taskId ? (
        <V4PaneConversationProvider key={`quick-entry-watch:${watched.taskId}`} scope={watched.scope}>
          <Watcher conversationId={watched.conversationId} taskId={watched.taskId} report={report} />
        </V4PaneConversationProvider>
      ) : null}
      {requests.map((request) => {
        if (request.kind === "ask") {
          const project = quickEntryProject(projects, request.workspace);
          if (!project) return null;
          const scope = projectScope(project);
          return (
            <V4PaneConversationProvider key={request.requestId} scope={scope}>
              <StartWorker
                conversationId={request.conversationId}
                workspace={workspaceKeyOf(project)}
                text={request.text}
                {...(request.preset ? { preset: request.preset } : {})}
                {...(request.image ? { image: request.image } : {})}
                report={report}
                onStarted={(taskId) => {
                  setWatched({ conversationId: request.conversationId, taskId, scope });
                  drop(request.requestId);
                }}
              />
            </V4PaneConversationProvider>
          );
        }
        if (request.kind !== "send" || !watched || !isWatchedSend(request, watched)) return null;
        return (
          <V4PaneConversationProvider key={request.requestId} scope={watched.scope}>
            <FollowUpWorker
              conversationId={request.conversationId}
              taskId={request.taskId}
              text={request.text}
              {...(request.image ? { image: request.image } : {})}
              report={report}
              done={() => drop(request.requestId)}
            />
          </V4PaneConversationProvider>
        );
      })}
    </>
  );
}
