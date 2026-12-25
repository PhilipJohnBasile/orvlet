import { projectTaskPendingContents } from "@/v4/taskPendingRead.js";
// Conversation reads and starts use the existing lease and command owner; Main only relays.
import { useEffect, useRef, useState } from "react";
import { completeNewModelSelection } from "@orvlet/provider";
import { useServices } from "@/hooks/useServices.js";
import {
  mcpBridgeError,
  type IdeContext,
  type McpBridgeError,
} from "@orvlet/shared";
import { mcpBridgeFirstInput, mcpBridgeTextWithIdeContext, projectLiveEnvironmentCallerMode, projectMcpBridgeTaskOutputAndFailure } from "./mcpBridgeProjection.js";
import {
  projectRemoteTaskDetail,
  type RemoteFormat,
} from "@/remote-control/remoteControlProjection.js";
import { logger } from "@/logger.js";
import { projectIdeTaskDiff } from "@/mcp-bridge/taskDiffProjection.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import { useV4Conversation } from "@/v4/V4ConversationContext.js";

const SNAPSHOT_TIMEOUT_MS = 15_000;

type Respond = (
  outcome: { ok: true; result: unknown } | { ok: false; error: McpBridgeError },
) => void;

export function TaskReadWorker({
  taskId,
  delegated,
  title,
  format,
  respond,
}: {
  taskId: string;
  delegated: boolean;
  title: string;
  format: RemoteFormat;
  respond: Respond;
}) {
  const { layer } = useV4Conversation();
  const latest = useRef({ title, format, respond });
  latest.current = { title, format, respond };

  useEffect(() => {
    const lease = layer.acquire(taskId);
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    const finish: Respond = (outcome) => {
      if (settled) return;
      settled = true;
      latest.current.respond(outcome);
    };
    const timer = setTimeout(
      () =>
        finish({
          ok: false,
          error: mcpBridgeError("unavailable", "The task could not be read in Orvlet."),
        }),
      SNAPSHOT_TIMEOUT_MS,
    );
    const handleSnapshot = () => {
      const state = lease.store.getState();
      const snapshot = state.status === "live" ? state.snapshot : null;
      if (settled || !snapshot || snapshot.sessionId !== taskId) return;
      clearTimeout(timer);
      finish({
        ok: true,
        result: {
          task: {
            ...projectRemoteTaskDetail(snapshot, latest.current.title, latest.current.format),
            environmentCallerMode: projectLiveEnvironmentCallerMode(snapshot, delegated),
            pendingContents: projectTaskPendingContents(snapshot),
            ...projectMcpBridgeTaskOutputAndFailure(snapshot),
          },
        },
      });
    };
    unsubscribe = lease.store.subscribe(handleSnapshot);
    handleSnapshot();
    return () => {
      clearTimeout(timer);
      unsubscribe?.();
      lease.release();
    };
  }, [delegated, layer, taskId]);

  return null;
}

/** Reads only successful, non-private file-diff rows from the selected local task's loaded window. */
export function TaskDiffWorker({
  taskId,
  workspace,
  title,
  respond,
}: {
  taskId: string;
  workspace: string;
  title: string;
  respond: Respond;
}) {
  const { layer } = useV4Conversation();
  const latest = useRef({ title, respond });
  latest.current = { title, respond };

  useEffect(() => {
    const lease = layer.acquire(taskId);
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    const finish: Respond = (outcome) => {
      if (settled) return;
      settled = true;
      latest.current.respond(outcome);
    };
    const timer = setTimeout(
      () =>
        finish({ ok: false, error: mcpBridgeError("unavailable", "The task diff could not be read in Orvlet.") }),
      SNAPSHOT_TIMEOUT_MS,
    );
    const handleSnapshot = () => {
      const snapshot = lease.store.getState().snapshot;
      if (settled || !snapshot || snapshot.sessionId !== taskId) return;
      clearTimeout(timer);
      finish({
        ok: true,
        result: projectIdeTaskDiff({
          rows: snapshot.rows.window,
          totalRows: snapshot.rows.totalCount,
          taskId,
          workspace,
          title: snapshot.meta.title || latest.current.title,
        }),
      });
    };
    unsubscribe = lease.store.subscribe(handleSnapshot);
    handleSnapshot();
    return () => {
      clearTimeout(timer);
      unsubscribe?.();
      lease.release();
    };
  }, [layer, taskId, workspace]);

  return null;
}

export function TaskStartWorker({
  workspace,
  prompt,
  mode,
  context,
  provider,
  model,
  modelOptions,
  outputSchema,
  respond,
}: {
  workspace: string;
  prompt: string;
  mode: "ask" | "plan";
  context: IdeContext | undefined;
  provider?: string;
  model?: string;
  modelOptions?: Record<string, string | number | boolean>;
  outputSchema?: Record<string, unknown>;
  respond: Respond;
}) {
  const { sendCommand } = useV4Conversation();
  const { modelSelectionService } = useServices();
  const respondRef = useRef(respond);
  respondRef.current = respond;
  // ActiveMcpBridge keys this mount by its admitted request ID. Parsed IDE objects may be new
  // on every render, so retain the original request independently of their object identity.
  const [input] = useState(() => ({ workspace, prompt, mode, provider, model,
    modelOptions: modelOptions ? { ...modelOptions } : undefined,
    outputSchema: outputSchema ? structuredClone(outputSchema) : undefined,
    context: context ? structuredClone(context) : undefined }));
  const phaseRef = useRef<"resolving" | "dispatched" | "settled">("resolving");

  useEffect(() => {
    if (phaseRef.current !== "resolving") return;
    let cancelled = false;
    let dispatched = false;
    const finish: Respond = (outcome) => {
      if (phaseRef.current === "settled") return;
      phaseRef.current = "settled";
      respondRef.current(outcome);
    };
    const resolveSelection = async () => {
      if (!input.provider || !input.model) return undefined;
      const reasoningLevel =
        typeof input.modelOptions?.reasoningLevel === "string" && input.modelOptions.reasoningLevel.trim()
          ? input.modelOptions.reasoningLevel.trim()
          : undefined;
      const selection = {
        providerId: input.provider,
        modelId: input.model,
        ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
      };
      const view = await modelSelectionService.getView({ selection, workspaceKey: input.workspace });
      const target = view.providers.find((candidate) => candidate.providerId === input.provider)?.models.find((candidate) => candidate.modelId === input.model);
      const completed = target?.config.enabled === false ? undefined : completeNewModelSelection(view, selection);
      if (!completed) throw new Error("The requested model is unavailable. Choose an available model.");
      return completed;
    };
    void resolveSelection().then((selection) => {
      if (cancelled || phaseRef.current !== "resolving") return;
      phaseRef.current = "dispatched";
      dispatched = true;
      const envelope = createCommandEnvelope({
        type: "createSession",
        sessionId: null,
        payload: {
          workspaceId: input.workspace,
          // Relayed from outside this Mac's own window: a remote-bridge turn (row #3453).
          firstInput: { ...mcpBridgeFirstInput(mcpBridgeTextWithIdeContext(input.prompt, input.context), input.mode, selection, input.outputSchema), turnOrigin: "remote-bridge" },
          ...(selection
            ? { config: { modelSelection: selection, ...(input.modelOptions ? { modelOptions: input.modelOptions } : {}) } }
            : input.provider || input.model || input.modelOptions
              ? {
                  config: {
                    ...(input.provider ? { provider: input.provider } : {}),
                    ...(input.model ? { model: input.model } : {}),
                    ...(input.modelOptions ? { modelOptions: input.modelOptions } : {}),
                  },
                }
              : {}),
        },
      });
      pendingCommandRegistry.record(envelope);
      return sendCommand(envelope)
        .then((ack) => {
          pendingCommandRegistry.applyAck(envelope, ack);
          if (ack.status === "accepted" && ack.result?.type === "createSession") {
            finish({ ok: true, result: { taskId: ack.result.sessionId, workspace: input.workspace } });
            return;
          }
          logger.warn("[mcp-bridge] createSession rejected", {
            status: ack.status,
            reasonCode: ack.reasonCode,
          });
          finish({
            ok: false,
            error: mcpBridgeError(
              "refused",
              "Orvlet could not start the task (check the project's default model).",
            ),
          });
        });
    })
      .catch((error: unknown) => {
        if (cancelled && !dispatched) return;
        logger.warn("[mcp-bridge] createSession failed", { error });
        finish({
          ok: false,
          error: mcpBridgeError("unavailable", "Orvlet could not start the task."),
        });
      });
    return () => { cancelled = true; };
  }, [input, sendCommand, modelSelectionService]);

  return null;
}
