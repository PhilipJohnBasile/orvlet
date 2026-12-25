import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  type ReactNode,
} from "react";
import type {
  CommandAck,
  CommandEnvelope,
  V4AttachmentPutParams,
  V4AttachmentPutResult,
  V4ConversationFileChangesParams,
  V4ConversationFileChangesResult,
  V4ConversationFileRewindPreviewParams,
  V4ConversationFileRewindPreviewResult,
  V4ConversationCheckpointsParams,
  V4ConversationCheckpointsResult,
  V4ConversationCheckpointFileStateParams,
  V4ConversationCheckpointFileStateResult,
  V4ConversationCheckpointRestorePreviewParams,
  V4ConversationCheckpointRestorePreviewResult,
  V4ConversationWorkflowRunArtifactDataParams,
  V4ConversationWorkflowRunArtifactDataResult,
  V4ConversationWorkflowRunArtifactReadParams,
  V4ConversationWorkflowRunArtifactReadResult,
  V4ConversationWorkflowRunArtifactsParams,
  V4ConversationWorkflowRunArtifactsResult,
  V4ConversationWorkflowRunNodeResultParams,
  V4ConversationWorkflowRunNodeResultResult,
  V4ConversationWorkflowRunWorkspaceParams,
  V4ConversationWorkflowRunWorkspaceResult,
  V4ConversationWorkflowRunEventsParams,
  V4ConversationWorkflowRunsParams,
  V4ConversationWorkflowRunEventsResult,
  V4ConversationWorkflowRunsResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { IServiceAccessor } from "@orvlet/services";
import { ServiceProvider } from "@/hooks/useServices.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { createAgentConversationTransport } from "@/v4/agentConversationTransport.js";
import type { ConversationAttachmentReadParams, ConversationTransport } from "@/v4/transport.js";
import type { PaneWorkspaceScope } from "@/v4/paneLayoutStore.js";
import { SessionDataLayer } from "@/v4/sessionDataLayer.js";
import { acquireWorkspaceConnection } from "@/v4/workspaceConnectionRegistry.js";
import type { AttachmentUploadOptions } from "@/v4/attachmentUploadTransaction.js";

export interface V4ConversationContextValue {
  layer: SessionDataLayer;
  rowsRange?: ConversationTransport["rowsRange"];
  sendCommand(envelope: CommandEnvelope): Promise<CommandAck>;
  fileChanges(params: V4ConversationFileChangesParams): Promise<V4ConversationFileChangesResult>;
  fileRewindPreview(
    params: V4ConversationFileRewindPreviewParams,
  ): Promise<V4ConversationFileRewindPreviewResult>;
  /** Checkpoint tree (specs/checkpoints.md); absent in providers that do not offer it. */
  checkpoints?(params: V4ConversationCheckpointsParams): Promise<V4ConversationCheckpointsResult>;
  checkpointRestorePreview?(
    params: V4ConversationCheckpointRestorePreviewParams,
  ): Promise<V4ConversationCheckpointRestorePreviewResult>;
  /** Row 3408: file state at a checkpoint (specs/trajectory-time-travel-row3408.md). */
  checkpointFileState?(
    params: V4ConversationCheckpointFileStateParams,
  ): Promise<V4ConversationCheckpointFileStateResult>;
  /** Workflow run event log page split (detail page audit); read-only, stateless, secure across time and releases. */
  workflowRunEvents(
    params: V4ConversationWorkflowRunEventsParams,
  ): Promise<V4ConversationWorkflowRunEventsResult>;
  /** Workflow run point (journal-backed after re-establishment). */
  workflowRuns(params: V4ConversationWorkflowRunsParams): Promise<V4ConversationWorkflowRunsResult>;
  /**
   * workflow run of**User Product**List (Cold Recovery) durable to read the law).⚠ The term: artifact = The script
   * `artifact.*` Published to the user, not run The top return value.
   */
  workflowRunArtifacts(
    params: V4ConversationWorkflowRunArtifactsParams,
  ): Promise<V4ConversationWorkflowRunArtifactsResult>;
  /** Pagination prefix (cursor = journal sequence). */
  workflowRunArtifactData(
    params: V4ConversationWorkflowRunArtifactDataParams,
  ): Promise<V4ConversationWorkflowRunArtifactDataResult>;
  /** The product content bytes, one chunk at a time (≤ 512 KiB); to the caller hook. */
  workflowRunArtifactRead(
    params: V4ConversationWorkflowRunArtifactReadParams,
  ): Promise<V4ConversationWorkflowRunArtifactReadResult>;
  /** The dwf script transcript list (files.* / git.* / world.run, not the original text). */
  workflowRunWorkspace(
    params: V4ConversationWorkflowRunWorkspaceParams,
  ): Promise<V4ConversationWorkflowRunWorkspaceResult>;
  /** A workspace node has cross text (fetched when it is expanded). */
  workflowRunNodeResult(
    params: V4ConversationWorkflowRunNodeResultParams,
  ): Promise<V4ConversationWorkflowRunNodeResultResult>;
  /** UI high-level wording; transport only inside begin/chunk/commit/abort. */
  attachmentPut(
    params: V4AttachmentPutParams,
    options?: AttachmentUploadOptions,
  ): Promise<V4AttachmentPutResult>;
  attachmentRead(
    params: ConversationAttachmentReadParams,
  ): ReturnType<ConversationTransport["attachmentRead"]>;
  attachmentReadRange(
    params: Parameters<ConversationTransport["attachmentReadRange"]>[0],
  ): ReturnType<ConversationTransport["attachmentReadRange"]>;
  onRuntimeRestart(listener: () => void): () => void;
  /**
   * The carried transport exposes runtime only when it exists (see ConversationTransport.onRuntimeLifecycle).
   * It is unavailable when workspace-dispose arrives; it is the only reliable change signal for draft pre-warming reconstruction.
   */
  onRuntimeLifecycle?(listener: (state: "available" | "unavailable") => void): () => void;
}

// Exported context returns statistics along with the statistics view transport itself
// Installed value directly after Provider injection, without V4ConversationProvider's workspace analysis link.
export const V4ConversationContext = createContext<V4ConversationContextValue | null>(null);

interface V4ConversationProviderProps {
  workspacePath: string;
  workspaceIdentity?: string;
  children: ReactNode;
}

function ReadyV4ConversationProvider({
  workspacePath,
  workspaceIdentity,
  children,
  services,
  remoteSessionId,
}: V4ConversationProviderProps & {
  services: IServiceAccessor;
  remoteSessionId: string | null;
}) {
  const { orvletAgentService } = services;
  const platform = usePlatform();
  const bundle = useMemo(() => {
    const transport = createAgentConversationTransport(orvletAgentService, {
      workspacePath,
      workspaceIdentity,
      // The main workspace resolver identified a remote endpoint, but it was abandoned
      // remoteSessionId: the remote absolute route is delivered to the aircraft orvlet-media. Only the local endpoint is injected into the converter.
      ...(remoteSessionId === null && platform.createLocalMediaPreviewUrl
        ? { createLocalMediaPreviewUrl: platform.createLocalMediaPreviewUrl }
        : {}),
    });
    const layer = new SessionDataLayer({ transport });
    return {
      layer,
      rowsRange: (params: Parameters<ConversationTransport["rowsRange"]>[0]) => transport.rowsRange(params),
      sendCommand: (envelope: CommandEnvelope) => transport.sendCommand(envelope),
      fileChanges: (params: V4ConversationFileChangesParams) => transport.fileChanges(params),
      fileRewindPreview: (params: V4ConversationFileRewindPreviewParams) =>
        transport.fileRewindPreview(params),
      checkpoints: (params: V4ConversationCheckpointsParams) => transport.checkpoints(params),
      checkpointRestorePreview: (params: V4ConversationCheckpointRestorePreviewParams) =>
        transport.checkpointRestorePreview(params),
      ...(transport.checkpointFileState
        ? {
            checkpointFileState: (params: V4ConversationCheckpointFileStateParams) =>
              transport.checkpointFileState!(params),
          }
        : {}),
      workflowRunEvents: (params: V4ConversationWorkflowRunEventsParams) =>
        transport.workflowRunEvents(params),
      workflowRunArtifacts: (params: V4ConversationWorkflowRunArtifactsParams) =>
        transport.workflowRunArtifacts(params),
      workflowRunArtifactData: (params: V4ConversationWorkflowRunArtifactDataParams) =>
        transport.workflowRunArtifactData(params),
      workflowRunArtifactRead: (params: V4ConversationWorkflowRunArtifactReadParams) =>
        transport.workflowRunArtifactRead(params),
      workflowRunWorkspace: (params: V4ConversationWorkflowRunWorkspaceParams) =>
        transport.workflowRunWorkspace(params),
      workflowRunNodeResult: (params: V4ConversationWorkflowRunNodeResultParams) =>
        transport.workflowRunNodeResult(params),
      workflowRuns: (params: V4ConversationWorkflowRunsParams) => transport.workflowRuns(params),
      attachmentPut: (params: V4AttachmentPutParams, options?: AttachmentUploadOptions) =>
        transport.attachmentPut(params, options),
      attachmentRead: (params) => transport.attachmentRead(params),
      attachmentReadRange: (params) => transport.attachmentReadRange(params),
      onRuntimeRestart: (listener: () => void) => transport.onRuntimeRestart(listener),
      ...(transport.onRuntimeLifecycle
        ? {
            onRuntimeLifecycle: (listener: (state: "available" | "unavailable") => void) =>
              transport.onRuntimeLifecycle?.(listener) ?? (() => {}),
          }
        : {}),
    } satisfies V4ConversationContextValue;
  }, [
    platform.createLocalMediaPreviewUrl,
    remoteSessionId,
    workspacePath,
    workspaceIdentity,
    orvletAgentService,
  ]);

  useEffect(() => {
    return () => {
      bundle.layer.dispose();
    };
  }, [bundle]);

  return (
    <ServiceProvider services={services}>
      <V4ConversationContext.Provider value={bundle}>{children}</V4ConversationContext.Provider>
    </ServiceProvider>
  );
}

/** Each workspace has exactly one host connection + a SessionDataLayer. */
export function V4ConversationProvider({
  workspacePath,
  workspaceIdentity,
  children,
}: V4ConversationProviderProps) {
  const resolution = useWorkspaceServicesResolution(workspacePath, undefined, workspaceIdentity);
  if (!resolution.rpcReady) {
    return null;
  }

  return (
    <ReadyV4ConversationProvider
      workspacePath={workspacePath}
      workspaceIdentity={workspaceIdentity}
      services={resolution.services}
      remoteSessionId={resolution.remoteSessionId}
    >
      {children}
    </ReadyV4ConversationProvider>
  );
}

export function useV4Conversation(): V4ConversationContextValue {
  const ctx = useContext(V4ConversationContext);
  if (!ctx) {
    throw new Error("useV4Conversation must be in V4ConversationProvider Internal use");
  }
  return ctx;
}

/**
 * There is no session context available. Give it to those **can** components
 * (static rendering, replaying, etc.) rendered in a host without a session
 * — the completion card in the transcript determines whether to attach the
 * data-fetching layer — it should be hung up, not painted cold.
 */
export function useHasV4Conversation(): boolean {
  return useContext(V4ConversationContext) !== null;
}

interface V4PaneConversationProviderProps {
  /** pane connected primary workspace (Connect the routing key). */
  scope: PaneWorkspaceScope;
  children: ReactNode;
}

/**
 * Per-pane database: connecting from workspaceConnectionRegistry rental
 * (same endpoint+workspaceKey panes share one transport + SessionDataLayer,
 * refCount + 30s keep-warm), and taking the pane's own services injection
 * of the tree — the attachment is uploaded, and the sessions-index guard
 * hook uses the pane's accessor, not the shell's current workspace.
 *
 * The distance target session store Not registered real services Keep time remote-waiting, Not covering subdates,
 * Therefore, it is not to stop an associated agent to create an connection or to launch an subscription; at the same time, it is never to fall back base services, Not for pane
 * Another independence runtime (Remote control protection limits ready after services Change new reference → Register to be kept
 * The original layer/transport Identity and in commit Stage one-to-date activation proxy.
 */
export function V4PaneConversationProvider({ scope, children }: V4PaneConversationProviderProps) {
  const targetResolution = useWorkspaceServicesResolution(
    scope.workspacePath,
    scope.remoteSessionId ?? null,
    scope.workspaceIdentity ?? null,
  );
  const resolvedScope = useMemo<PaneWorkspaceScope>(
    () => ({
      workspacePath: scope.workspacePath,
      ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
      ...(targetResolution.remoteSessionId
        ? { remoteSessionId: targetResolution.remoteSessionId }
        : {}),
    }),
    [scope.workspaceIdentity, scope.workspacePath, targetResolution.remoteSessionId],
  );
  if (!targetResolution.rpcReady) {
    return null;
  }

  // Distance in recovery pane Maybe only workspaceIdentity. resolver Analyzed the real
  // remoteSessionId If you still have the original scope Transmitted to registry, will be __base__ and the distance endpoint
  // Each building a data layer, the end may fall to invisible store. ready After the unified use of the analysis scope.
  return (
    <ReadyV4PaneConversationProvider scope={resolvedScope} services={targetResolution.services}>
      {children}
    </ReadyV4PaneConversationProvider>
  );
}

function ReadyV4PaneConversationProvider({
  scope,
  services,
  children,
}: Pick<V4PaneConversationProviderProps, "scope" | "children"> & {
  services: IServiceAccessor;
}) {
  const agentService = services.orvletAgentService;
  const platform = usePlatform();

  // Same useMemo as V4ConversationProvider, synchronized Company (Sync)
  // mode renderer, no StrictMode, no duplicate memo; when deps change, the
  // new rental effect cleanup releases the old rental — same key when
  // refCount does not fall, keep-warm keeps the key and trembling.
  const bundle = useMemo(() => {
    const lease = acquireWorkspaceConnection(
      {
        workspacePath: scope.workspacePath,
        ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
        ...(scope.remoteSessionId ? { remoteSessionId: scope.remoteSessionId } : {}),
      },
      agentService,
      scope.remoteSessionId ? undefined : platform.createLocalMediaPreviewUrl,
    );
    return {
      lease,
      value: {
        layer: lease.layer,
        rowsRange: (params: Parameters<ConversationTransport["rowsRange"]>[0]) => lease.transport.rowsRange(params),
        sendCommand: (envelope: CommandEnvelope) => lease.transport.sendCommand(envelope),
        fileChanges: (params: V4ConversationFileChangesParams) =>
          lease.transport.fileChanges(params),
        fileRewindPreview: (params: V4ConversationFileRewindPreviewParams) =>
          lease.transport.fileRewindPreview(params),
        checkpoints: (params: V4ConversationCheckpointsParams) =>
          lease.transport.checkpoints(params),
        checkpointRestorePreview: (params: V4ConversationCheckpointRestorePreviewParams) =>
          lease.transport.checkpointRestorePreview(params),
        ...(lease.transport.checkpointFileState
          ? {
              checkpointFileState: (params: V4ConversationCheckpointFileStateParams) =>
                lease.transport.checkpointFileState!(params),
            }
          : {}),
        workflowRunEvents: (params: V4ConversationWorkflowRunEventsParams) =>
          lease.transport.workflowRunEvents(params),
        workflowRunArtifacts: (params: V4ConversationWorkflowRunArtifactsParams) =>
          lease.transport.workflowRunArtifacts(params),
        workflowRunArtifactData: (params: V4ConversationWorkflowRunArtifactDataParams) =>
          lease.transport.workflowRunArtifactData(params),
        workflowRunArtifactRead: (params: V4ConversationWorkflowRunArtifactReadParams) =>
          lease.transport.workflowRunArtifactRead(params),
        workflowRunWorkspace: (params: V4ConversationWorkflowRunWorkspaceParams) =>
          lease.transport.workflowRunWorkspace(params),
        workflowRunNodeResult: (params: V4ConversationWorkflowRunNodeResultParams) =>
          lease.transport.workflowRunNodeResult(params),
        workflowRuns: (params: V4ConversationWorkflowRunsParams) =>
          lease.transport.workflowRuns(params),
        attachmentPut: (params: V4AttachmentPutParams, options?: AttachmentUploadOptions) =>
          lease.transport.attachmentPut(params, options),
        attachmentRead: (params) => lease.transport.attachmentRead(params),
        attachmentReadRange: (params) => lease.transport.attachmentReadRange(params),
        onRuntimeRestart: (listener: () => void) => lease.transport.onRuntimeRestart(listener),
        ...(lease.transport.onRuntimeLifecycle
          ? {
              onRuntimeLifecycle: (listener: (state: "available" | "unavailable") => void) =>
                lease.transport.onRuntimeLifecycle?.(listener) ?? (() => {}),
            }
          : {}),
      } satisfies V4ConversationContextValue,
    };
  }, [
    agentService,
    platform.createLocalMediaPreviewUrl,
    scope.workspacePath,
    scope.workspaceIdentity,
    scope.remoteSessionId,
  ]);

  useLayoutEffect(() => {
    // acquire occurring in render, Only responsible for stable rental; remote proxy Generations Caused store Updated and
    // The re-abonnement must wait commit, Avoid synchronizing the existing updates in the rendering phase pane.
    bundle.lease.activateRemoteService();
  }, [bundle]);

  useEffect(() => {
    return () => {
      bundle.lease.release();
    };
  }, [bundle]);

  return (
    <ServiceProvider services={services}>
        <V4ConversationContext.Provider value={bundle.value}>
          {children}
        </V4ConversationContext.Provider>
    </ServiceProvider>
  );
}
