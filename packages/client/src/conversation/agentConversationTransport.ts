import { sendWithConversationDelayE2E } from "./conversationTransportDelayE2E.js";
/* oxlint-disable eslint(max-lines) -- the download, read, and runtime lifecycle of this transport keep the boundary with the host. */
// Bridge on the desktop/host side of ConversationTransport to IOrvletAgentService's v4 transport.
// (By the injection principle — the data layer does not perceive host details,
// web can switch to a direct ws relay in a single step).
import { TASK_SHARE_MAX_ATTACHMENT_BYTES } from "@orvlet/shared/taskShare";
import type { IOrvletAgentService } from "@orvlet/services";
import {
  conversationTopicFrameSchema,
  PROTOCOL_V4_LIMITS,
  parseConversationTopic,
  TopicWireFrameAssembler,
  type CommandAck,
  type CommandEnvelope,
  type CommandsQueryParams,
  type CommandsQueryResult,
  type ConversationTopicFrame,
  type ConversationTopicWireCandidate,
  type ConversationResyncParams,
  type SubscribeParams,
  type TopicFrameDeliveryKind,
  type V4AttachmentPutParams,
  type V4AttachmentPutResult,
  type V4ConversationFileChangesParams,
  type V4ConversationFileChangesResult,
  type V4ConversationFileRewindPreviewParams,
  type V4ConversationFileRewindPreviewResult,
  type V4ConversationCheckpointsParams,
  type V4ConversationCheckpointsResult,
  type V4ConversationCheckpointFileStateParams,
  type V4ConversationCheckpointFileStateResult,
  type V4ConversationCheckpointRestorePreviewParams,
  type V4ConversationCheckpointRestorePreviewResult,
  type V4ConversationPlansParams,
  type V4ConversationPlansResult,
  type V4ConversationRowsRangeParams,
  type V4ConversationRowsRangeResult,
  type V4ConversationSubscribeResult,
  type V4ConversationResyncResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { ConversationTransport } from "./transport.js";
import { ensureAgentV4ConnectionHandshake } from "./agentV4ConnectionHandshake.js";
import { createWorkflowRunTransportMethods } from "./agentConversationTransportWorkflowRuns.js";
import { createAckActivationBarrier } from "./ackActivationBarrier.js";
import { createTopicWireDecoder } from "./topicWireDecoder.js";
import { logger } from "./logger.js";
import {
  uploadAttachmentTransaction,
  type AttachmentUploadOptions,
} from "./attachmentUploadTransaction.js";

interface AgentConversationTransportTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  /** Desktop local media protocol URL; not injected on web/remote, so keep reading it in pieces. */
  createLocalMediaPreviewUrl?: (path: string) => string;
}

type ConversationV4AgentService = Pick<
  IOrvletAgentService,
  | "subscribeConversationV4"
  | "resyncConversationV4"
  | "helloConversationV4"
  | "initializeConversationV4"
  | "unsubscribeConversationV4"
  | "sendConversationCommandV4"
  | "queryConversationCommandsV4"
  | "conversationRowsRangeV4"
  | "conversationPlansV4"
  | "conversationWorkflowRunEventsV4"
  | "conversationWorkflowRunsV4"
  | "conversationWorkflowRunArtifactsV4"
  | "conversationWorkflowRunArtifactDataV4"
  | "conversationWorkflowRunArtifactReadV4"
  | "conversationWorkflowRunWorkspaceV4"
  | "conversationWorkflowRunNodeResultV4"
  | "conversationFileChangesV4"
  | "conversationFileRewindPreviewV4"
  | "conversationCheckpointsV4"
  | "conversationCheckpointRestorePreviewV4"
  | "conversationCheckpointFileStateV4"
  | "attachmentBeginV4"
  | "attachmentChunkV4"
  | "attachmentCommitV4"
  | "attachmentAbortV4"
  | "attachmentPreviewSourceV4"
  | "attachmentReadV4"
  | "onDynamicConversationFrame"
  | "onAgentRuntimeRestarted"
> &
  Partial<Pick<IOrvletAgentService, "onAgentRuntimeLifecycle" | "conversationAttachmentReadV4">>;

/**
 * one one host The connection (= a workspace)on v4 conversation the transmission.
 * connectionId by host It is the side; it is only responsible workspace Positioning and monitoring the life cycle.
 */
export function createAgentConversationTransport(
  agentService: ConversationV4AgentService,
  target: AgentConversationTransportTarget,
): ConversationTransport {
  const workspace = {
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
  };
  const ensureHandshake = () => ensureAgentV4ConnectionHandshake(agentService);
  const unresolvedCommandIds = new Set<string>();
  let pendingAcks: string[] = [];
  const listeners = new Set<
    (frame: ConversationTopicFrame, context?: { deliveryKind: TopicFrameDeliveryKind }) => void
  >();
  const faultListeners = new Set<
    (fault: {
      topic: string;
      subscriptionId: string;
      reasonCode?: string;
      deliveryKind?: TopicFrameDeliveryKind;
    }) => void
  >();
  const runtimeRestartListeners = new Set<
    Parameters<ConversationTransport["onRuntimeRestart"]>[0]
  >();
  const runtimeLifecycleListeners = new Set<(state: "available" | "unavailable") => void>();
  const decoder = createTopicWireDecoder(
    new TopicWireFrameAssembler(conversationTopicFrameSchema),
    (frame: ConversationTopicFrame, deliveryKind) => {
      for (const listener of listeners) listener(frame, { deliveryKind });
    },
    (fault) => {
      for (const listener of faultListeners) listener(fault);
    },
  );
  const barrier = createAckActivationBarrier<ConversationTopicWireCandidate>((wire) => {
    decoder.accept(wire);
  });
  const topicBySubscriptionId = new Map<string, string>();
  let upstream: { dispose(): void } | null = null;
  let runtimeRestartUpstream: { dispose(): void } | null = null;
  let runtimeLifecycleUpstream: { dispose(): void } | null = null;
  let runtimeGeneration = 0;
  const targetWorkspaceKey = target.workspaceIdentity?.trim() || target.workspacePath;
  const lifecycleContext = {
    workspaceKey: targetWorkspaceKey,
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
  };

  const decodeBase64Chunk = (value: string): Uint8Array => {
    const decoded = atob(value);
    const bytes = new Uint8Array(decoded.length);
    for (let index = 0; index < decoded.length; index += 1) {
      bytes[index] = decoded.charCodeAt(index);
    }
    return bytes;
  };
  return {
    async subscribe(params: SubscribeParams): Promise<V4ConversationSubscribeResult> {
      const sessionId = parseConversationTopic(params.topic);
      if (!sessionId) {
        return Promise.reject(new Error(`Unsupported v4 topic: ${params.topic}`));
      }
      const startedAt = Date.now();
      logger.lifecycle.info("v4 conversation subscription started", {
        ...lifecycleContext,
        event: "v4.conversation.subscribe.started",
        module: "ui.v4.conversation_transport",
        runtimeGeneration,
        sessionId,
        status: "started",
        topic: params.topic,
      });
      let pending: ReturnType<typeof barrier.begin> | undefined;
      try {
        await ensureHandshake();
        pending = barrier.begin(params.topic);
        const subscribeRuntimeGeneration = runtimeGeneration;
        const result = await agentService.subscribeConversationV4({
          ...workspace,
          sessionId,
          ...(params.base ? { base: params.base } : {}),
          ...(params.visibility ? { visibility: params.visibility } : {}),
        });
        if (subscribeRuntimeGeneration !== runtimeGeneration) {
          // previous runtime The Late ACK Possibly new runtime of subId; Only here
          // Lost local pending, Not to the new runtime Blind with the same name subscription.
          barrier.cancel(pending);
          logger.lifecycle.warn("v4 conversation subscription ACK became stale", {
            ...lifecycleContext,
            durationMs: Date.now() - startedAt,
            event: "v4.conversation.subscribe.stale_ack",
            module: "ui.v4.conversation_transport",
            runtimeGeneration,
            sessionId,
            status: "failed",
            topic: params.topic,
          });
          throw new Error("fault.subscription.runtimeRestarted");
        }
        try {
          barrier.bind(pending, result.ack.subscriptionId);
        } catch (error) {
          // ACK Previous physical batch Once the border is not complete, it must be withdrawn host
          // subscription and clarify fault to the calling party, not to return one activate of ACK.
          try {
            await agentService.unsubscribeConversationV4({
              ...workspace,
              subscriptionId: result.ack.subscriptionId,
            });
          } catch (cleanupError) {
            logger.warn("[v4-conversation] failed to undo rejected subscription", cleanupError);
          }
          throw error;
        }
        topicBySubscriptionId.set(result.ack.subscriptionId, params.topic);
        logger.lifecycle.info("v4 conversation subscription acknowledged", {
          ...lifecycleContext,
          durationMs: Date.now() - startedAt,
          event: "v4.conversation.subscribe.acknowledged",
          module: "ui.v4.conversation_transport",
          runtimeGeneration,
          sessionId,
          status: "completed",
          subscriptionId: result.ack.subscriptionId,
          topic: params.topic,
        });
        return result;
      } catch (error) {
        if (pending) barrier.cancel(pending);
        logger.lifecycle.warn("v4 conversation subscription failed", {
          ...lifecycleContext,
          durationMs: Date.now() - startedAt,
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "v4.conversation.subscribe.failed",
          module: "ui.v4.conversation_transport",
          runtimeGeneration,
          sessionId,
          status: "failed",
          topic: params.topic,
        });
        throw error;
      }
    },
    activate(subscriptionId: string): void {
      const activation = barrier.activate(subscriptionId);
      if (activation?.previousSubscriptionId) {
        decoder.discard(activation.topic, activation.previousSubscriptionId);
        topicBySubscriptionId.delete(activation.previousSubscriptionId);
      }
      logger.lifecycle.info("v4 conversation subscription activated", {
        ...lifecycleContext,
        event: "v4.conversation.subscribe.activated",
        module: "ui.v4.conversation_transport",
        runtimeGeneration,
        status: "completed",
        subscriptionId,
        ...(activation?.topic ? { topic: activation.topic } : {}),
      });
    },
    async resync(params: ConversationResyncParams): Promise<V4ConversationResyncResult> {
      await ensureHandshake();
      const topic = topicBySubscriptionId.get(params.subscriptionId);
      if (!topic) throw new Error("fault.subscription.notOwned");
      // must be in RPC Released in advance decoder fail-closed the door; assembler ordinal tombstone still retained,
      // Therefore with read Earlier than Promise continuation Arrived K+1 recovery may enter,<=K Still lost.
      decoder.recover(topic, params.subscriptionId);
      return agentService.resyncConversationV4({
        ...workspace,
        subscriptionId: params.subscriptionId,
        base: params.base,
        ...(params.forceSnapshot !== undefined ? { forceSnapshot: params.forceSnapshot } : {}),
      });
    },
    async unsubscribe(subscriptionId: string): Promise<void> {
      // local ownership Release first; old service proxy of handshake/RPC It is not possible to continue to blame when it fails.
      const startedAt = Date.now();
      barrier.forget(subscriptionId);
      const subscriptionTopic = topicBySubscriptionId.get(subscriptionId);
      topicBySubscriptionId.delete(subscriptionId);
      if (subscriptionTopic) decoder.discard(subscriptionTopic, subscriptionId);
      logger.lifecycle.info("v4 conversation unsubscription started", {
        ...lifecycleContext,
        event: "v4.conversation.unsubscribe.started",
        module: "ui.v4.conversation_transport",
        runtimeGeneration,
        status: "started",
        subscriptionId,
        ...(subscriptionTopic ? { topic: subscriptionTopic } : {}),
      });
      try {
        await ensureHandshake();
        await agentService.unsubscribeConversationV4({
          ...workspace,
          subscriptionId,
        });
        logger.lifecycle.info("v4 conversation unsubscription completed", {
          ...lifecycleContext,
          durationMs: Date.now() - startedAt,
          event: "v4.conversation.unsubscribe.completed",
          module: "ui.v4.conversation_transport",
          runtimeGeneration,
          status: "completed",
          subscriptionId,
          ...(subscriptionTopic ? { topic: subscriptionTopic } : {}),
        });
      } catch (error) {
        logger.lifecycle.warn("v4 conversation unsubscription failed", {
          ...lifecycleContext,
          durationMs: Date.now() - startedAt,
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "v4.conversation.unsubscribe.failed",
          module: "ui.v4.conversation_transport",
          runtimeGeneration,
          status: "failed",
          subscriptionId,
          ...(subscriptionTopic ? { topic: subscriptionTopic } : {}),
        });
        throw error;
      }
    },
    async sendCommand(envelope: CommandEnvelope): Promise<CommandAck> {
      const hello = await ensureHandshake();
      const payload = envelope.payload as {
        planEnabled?: boolean;
        config?: { planEnabled?: boolean };
        firstInput?: { planEnabled?: boolean };
      };
      // previous Host It will remove the unknown field; it cannot be taken yolo + Plan The error is made to complete access.
      if (
        hello.capabilities.independentPlanState !== true &&
        (payload.planEnabled || payload.config?.planEnabled || payload.firstInput?.planEnabled)
      ) {
        throw new Error("proto.independentPlanUnsupported");
      }
      // Exactly-once replay (specs/request-replay.md): acknowledge results already received and restate
      // the ids still unresolved, so the Host frees only what this client no longer needs.
      unresolvedCommandIds.add(envelope.commandId);
      const ackedCommandIds = pendingAcks;
      pendingAcks = [];
      try {
        const ack = await sendWithConversationDelayE2E(() =>
          agentService.sendConversationCommandV4({
            ...workspace,
            envelope,
            ackedCommandIds,
            unresolvedCommandIds: [...unresolvedCommandIds],
          }),
        );
        unresolvedCommandIds.delete(envelope.commandId);
        pendingAcks.push(envelope.commandId);
        return ack;
      } catch (error) {
        pendingAcks = [...ackedCommandIds, ...pendingAcks];
        throw error;
      }
    },
    async queryCommands(params: CommandsQueryParams): Promise<CommandsQueryResult> {
      await ensureHandshake();
      return agentService.queryConversationCommandsV4({
        ...workspace,
        commands: params.commands,
      });
    },
    async rowsRange(params: V4ConversationRowsRangeParams): Promise<V4ConversationRowsRangeResult> {
      await ensureHandshake();
      return agentService.conversationRowsRangeV4({
        ...workspace,
        sessionId: params.sessionId,
        ...(params.beforeRowId !== undefined ? { beforeRowId: params.beforeRowId } : {}),
        limit: params.limit,
        ...(params.sharePage ? { sharePage: params.sharePage } : {}),
      });
    },
    async plans(params: V4ConversationPlansParams): Promise<V4ConversationPlansResult> {
      await ensureHandshake();
      return agentService.conversationPlansV4({
        ...workspace,
        sessionId: params.sessionId,
      });
    },
    // dwf journal Two read-only queries opened on agentConversationTransportWorkflowRuns.ts (max-lines the border).
    ...createWorkflowRunTransportMethods({ agentService, ensureHandshake, workspace }),
    async fileChanges(
      params: V4ConversationFileChangesParams,
    ): Promise<V4ConversationFileChangesResult> {
      await ensureHandshake();
      return agentService.conversationFileChangesV4({
        ...workspace,
        sessionId: params.sessionId,
        target: params.target,
        baseRevision: params.baseRevision,
        baseLogEpoch: params.baseLogEpoch,
      });
    },
    async checkpoints(
      params: V4ConversationCheckpointsParams,
    ): Promise<V4ConversationCheckpointsResult> {
      await ensureHandshake();
      if (!agentService.conversationCheckpointsV4) {
        throw new Error("Checkpoints are not available for this workspace.");
      }
      return agentService.conversationCheckpointsV4({ ...workspace, sessionId: params.sessionId });
    },
    async checkpointRestorePreview(
      params: V4ConversationCheckpointRestorePreviewParams,
    ): Promise<V4ConversationCheckpointRestorePreviewResult> {
      await ensureHandshake();
      if (!agentService.conversationCheckpointRestorePreviewV4) {
        throw new Error("Checkpoints are not available for this workspace.");
      }
      return agentService.conversationCheckpointRestorePreviewV4({
        ...workspace,
        sessionId: params.sessionId,
        checkpointId: params.checkpointId,
      });
    },
    async checkpointFileState(
      params: V4ConversationCheckpointFileStateParams,
    ): Promise<V4ConversationCheckpointFileStateResult> {
      await ensureHandshake();
      if (!agentService.conversationCheckpointFileStateV4) {
        throw new Error("Retrying from a checkpoint is not available for this workspace.");
      }
      return agentService.conversationCheckpointFileStateV4({
        ...workspace,
        sessionId: params.sessionId,
        checkpointId: params.checkpointId,
      });
    },
    async fileRewindPreview(
      params: V4ConversationFileRewindPreviewParams,
    ): Promise<V4ConversationFileRewindPreviewResult> {
      await ensureHandshake();
      return agentService.conversationFileRewindPreviewV4({
        ...workspace,
        sessionId: params.sessionId,
        target: params.target,
        baseRevision: params.baseRevision,
        baseLogEpoch: params.baseLogEpoch,
      });
    },
    async attachmentPut(
      params: V4AttachmentPutParams,
      options?: AttachmentUploadOptions,
    ): Promise<V4AttachmentPutResult> {
      await ensureHandshake();
      return uploadAttachmentTransaction(agentService, workspace, params, options);
    },
    async attachmentRead(params) {
      params.signal?.throwIfAborted();
      await ensureHandshake();
      params.signal?.throwIfAborted();
      if (!params.readOnlyShare && target.createLocalMediaPreviewUrl && params.mediaType?.startsWith("video/")) {
        const source = await agentService.attachmentPreviewSourceV4({
          ...workspace,
          sessionId: params.sessionId,
          ref: params.ref,
          ...(params.target ? { target: params.target } : {}),
          ...(params.attachmentIndex !== undefined
            ? { attachmentIndex: params.attachmentIndex }
            : {}),
        });
        params.signal?.throwIfAborted();
        if (source.kind === "local_path") {
          return {
            url: target.createLocalMediaPreviewUrl(source.path),
            mediaType: source.mediaType,
          };
        }
      }
      const chunks: Uint8Array[] = [];
      let offset = 0;
      let totalBytes: number | null = null;
      let mediaType: string | null = null;

      for (let chunkIndex = 0; ; chunkIndex += 1) {
        params.signal?.throwIfAborted();
        // The video was sent to read the misused upload transaction 64-chunk The limit, which leads 20MiB The above video is unprecedented.
        if (chunkIndex >= PROTOCOL_V4_LIMITS.attachmentPreviewMaxChunks) {
          throw new Error("fault.attachment.previewTooManyChunks");
        }
        const request = {
          ...workspace,
          sessionId: params.sessionId,
          ref: params.ref,
          ...(params.target ? { target: params.target } : {}),
          ...(params.attachmentIndex !== undefined
            ? { attachmentIndex: params.attachmentIndex }
            : {}),
          offset,
          limit: PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes,
        };
        const result = params.readOnlyShare
          ? await (() => {
              if (!agentService.conversationAttachmentReadV4 || !params.target || params.attachmentIndex === undefined) {
                throw new Error("This attachment has no authorized sharing target.");
              }
              return agentService.conversationAttachmentReadV4({ ...request, target: params.target, attachmentIndex: params.attachmentIndex });
            })()
          : await agentService.attachmentReadV4(request);
        // The Old request-id Protection will only ignore late to the result, Dialog After closing it will continue
        // Most of 30MiB High-level reading has an abolition meaning, in every way chunk Stop immediately after returning.
        params.signal?.throwIfAborted();
        if (params.readOnlyShare && result.totalBytes > TASK_SHARE_MAX_ATTACHMENT_BYTES) {
          throw new Error("This attachment is too large to share.");
        }
        totalBytes ??= result.totalBytes;
        mediaType ??= result.mediaType;
        if (result.totalBytes !== totalBytes || result.mediaType !== mediaType) {
          throw new Error("fault.attachment.previewChangedDuringRead");
        }
        const chunk = decodeBase64Chunk(result.dataBase64);
        const nextOffset = offset + chunk.byteLength;
        if (nextOffset > totalBytes) {
          throw new Error("fault.attachment.previewSizeMismatch");
        }
        if (result.nextOffset !== null && result.nextOffset !== nextOffset) {
          throw new Error("fault.attachment.previewOffsetMismatch");
        }
        chunks.push(chunk);
        if (result.nextOffset === null) {
          if (nextOffset !== totalBytes) {
            throw new Error("fault.attachment.previewTruncated");
          }
          params.signal?.throwIfAborted();
          const bytes = new Uint8Array(totalBytes);
          let writeOffset = 0;
          for (const part of chunks) {
            bytes.set(part, writeOffset);
            writeOffset += part.byteLength;
          }
          return { bytes, mediaType };
        }
        if (chunk.byteLength === 0) {
          throw new Error("fault.attachment.previewEmptyChunk");
        }
        offset = result.nextOffset;
      }
    },
    async attachmentReadRange(params) {
      params.signal?.throwIfAborted();
      await ensureHandshake();
      params.signal?.throwIfAborted();
      const read = params.readOnlyShare ? agentService.conversationAttachmentReadV4 : agentService.attachmentReadV4;
      if (!read || (params.readOnlyShare && (!params.target || params.attachmentIndex === undefined))) throw new Error("This attachment has no authorized sharing target.");
      const result = await read.call(agentService, {
        ...workspace,
        sessionId: params.sessionId,
        ref: params.ref,
        ...(params.target ? { target: params.target } : {}),
        ...(params.attachmentIndex !== undefined
          ? { attachmentIndex: params.attachmentIndex }
          : {}),
        ...(params.readOnlyShare ? { readOnlyShare: true, ...(params.binding ? { binding: params.binding } : {}) } : {}),
        offset: params.offset,
        limit: params.limit,
      });
      params.signal?.throwIfAborted();
      return {
        bytes: decodeBase64Chunk(result.dataBase64),
        mediaType: result.mediaType,
        totalBytes: result.totalBytes,
        ...("binding" in result && typeof result.binding === "string" ? { binding: result.binding } : {}),
        nextOffset: result.nextOffset,
      };
    },
    onFrame(
      listener: (
        frame: ConversationTopicFrame,
        context?: { deliveryKind: TopicFrameDeliveryKind },
      ) => void,
    ): () => void {
      listeners.add(listener);
      if (!upstream) {
        upstream = agentService.onDynamicConversationFrame(workspace)((frame) =>
          barrier.accept(frame),
        );
        logger.lifecycle.info("v4 conversation frame upstream attached", {
          ...lifecycleContext,
          event: "v4.conversation.frames.upstream_attached",
          listenerCount: listeners.size,
          module: "ui.v4.conversation_transport",
          runtimeGeneration,
          status: "completed",
        });
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          upstream?.dispose();
          upstream = null;
          logger.lifecycle.info("v4 conversation frame upstream detached", {
            ...lifecycleContext,
            event: "v4.conversation.frames.upstream_detached",
            listenerCount: 0,
            module: "ui.v4.conversation_transport",
            runtimeGeneration,
            status: "completed",
          });
        }
      };
    },
    onAssemblyFault(listener) {
      faultListeners.add(listener);
      return () => faultListeners.delete(listener);
    },
    onRuntimeRestart(listener) {
      runtimeRestartListeners.add(listener);
      runtimeRestartUpstream ??= agentService.onAgentRuntimeRestarted((event) => {
        if (event.workspaceKey !== targetWorkspaceKey) return;
        runtimeGeneration += 1;
        // runtime generation can be reused subId/ordinal; ownership and assembler The atom must fail.
        barrier.clear();
        decoder.clear();
        topicBySubscriptionId.clear();
        for (const restartListener of runtimeRestartListeners) restartListener("runtimeRestart");
      });
      return () => {
        runtimeRestartListeners.delete(listener);
        if (runtimeRestartListeners.size === 0) {
          runtimeRestartUpstream?.dispose();
          runtimeRestartUpstream = null;
        }
      };
    },
    ...(agentService.onAgentRuntimeLifecycle
      ? {
          onRuntimeLifecycle(listener: (state: "available" | "unavailable") => void) {
            runtimeLifecycleListeners.add(listener);
            runtimeLifecycleUpstream ??=
              agentService.onAgentRuntimeLifecycle?.((event) => {
                if (event.workspaceKey !== targetWorkspaceKey) return;
                // Only to move, not to move runtimeGeneration/barrier/decoder/topicBySubscriptionId: that is
                // onRuntimeRestart The Word (New) runtime already exists and can safely be resubscribed). unavailable when
                // previous CLI The dead will no longer come, but they will increase in advance generation Let it be later restart of
                // ownership Determining the wrong place. available and restart At the same time arriving, clear reasons that way was completed.
                for (const lifecycleListener of runtimeLifecycleListeners) {
                  lifecycleListener(event.state);
                }
              }) ?? null;
            return () => {
              runtimeLifecycleListeners.delete(listener);
              if (runtimeLifecycleListeners.size === 0) {
                runtimeLifecycleUpstream?.dispose();
                runtimeLifecycleUpstream = null;
              }
            };
          },
        }
      : {}),
  };
}
