// by endpoint + workspaceKey: recycled conversation connection registry (refcount + keep-warm)
// — multiple panes share the workspace connection layer.
// the same endpoint and workspace: multiple panes share one transport + a SessionDataLayer
// (same session, multiple panes: within the layer, per-topic refCount uses a single subscription, without triggering CLI
// (connectionId, topic) subscription replacement), composed with sessionsIndexRegistry, at two or more points:
// - 30s keep-warm: do not dispose immediately when refCount drops (guards against pane close/open thrash);
// - agentService change: remote entries keep their layer/transport identity and simply switch to the latest proxy;
//   local __base__ entries are restored with the new service.
import type { IOrvletAgentService } from "@orvlet/services";
import { createAgentConversationTransport } from "@/v4/agentConversationTransport.js";
import { remoteAgentServiceGeneration } from "@/lib/remoteAgentServiceGeneration.js";
import { ReplaceableConversationTransport } from "@/v4/replaceableConversationTransport.js";
import { SessionDataLayer } from "@/v4/sessionDataLayer.js";
import type { ConversationTransport } from "@/v4/transport.js";
import { logger } from "@/logger.js";

/** agentService registration is required (= the conversation transport dependency; makes injection easy to test). */
export type WorkspaceConnectionAgentService = Pick<
  IOrvletAgentService,
  | "helloConversationV4"
  | "initializeConversationV4"
  | "subscribeConversationV4"
  | "resyncConversationV4"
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
>;

interface WorkspaceConnectionScope {
  /** = the pane is connected to the primary workspace (the connection routing key). */
  workspacePath: string;
  workspaceIdentity?: string;
  /** endpoint field: the remoteSessionId of a remote shard; absent = local __base__. */
  remoteSessionId?: string;
}

/** The pane holds the connectivity lease; release and wait. */
/**
 * useSavedWorkflowLauncher's return type contains a lease; declaration generation requires preserving the named exports.
 * @lintignore
 */
export interface WorkspaceConnectionLease {
  readonly layer: SessionDataLayer;
  readonly transport: ConversationTransport;
  /** The React commit activates the remote lease service; the local lease is a no-op. */
  activateRemoteService(): void;
  release(): void;
}

interface RegistryEntry {
  key: string;
  agentService: WorkspaceConnectionAgentService;
  agentServiceGeneration: number;
  transport: ConversationTransport;
  replaceableTransport: ReplaceableConversationTransport | null;
  layer: SessionDataLayer;
  refCount: number;
  keepWarmTimer: ReturnType<typeof setTimeout> | null;
  /** local service entries removed from the registry after a generation change: dispose immediately at final lease release. */
  stale: boolean;
}

const registry = new Map<string, RegistryEntry>();

/** The aircraft endpoint The key (and sessionsIndexRegistry / task list shardKey The line is consistent). */
const LOCAL_WORKSPACE_CONNECTION_ENDPOINT = "__base__";

/** Cited to zero after delay release window ( ms); and SessionDataLayer keep-warm the same level. */
const WORKSPACE_CONNECTION_KEEP_WARM_MS = 30_000;

/** Registration key = endpoint + workspaceKey (same workspaceKey differently endpoint not to share). */
function buildWorkspaceConnectionKey(scope: WorkspaceConnectionScope): string {
  const workspaceKey = scope.workspaceIdentity?.trim() || scope.workspacePath;
  return `${scope.remoteSessionId ?? LOCAL_WORKSPACE_CONNECTION_ENDPOINT} ${workspaceKey}`;
}

function disposeEntry(entry: RegistryEntry): void {
  if (entry.keepWarmTimer !== null) {
    clearTimeout(entry.keepWarmTimer);
    entry.keepWarmTimer = null;
  }
  entry.layer.dispose();
}

function releaseEntry(entry: RegistryEntry): void {
  entry.refCount -= 1;
  if (entry.refCount > 0) {
    logger.lifecycle.info("v4 workspace connection lease released", {
      event: "v4.workspace_connection.release",
      key: entry.key,
      module: "ui.v4.workspace_connection_registry",
      refCount: entry.refCount,
      status: "completed",
    });
    return;
  }
  if (entry.stale) {
    // The register has been removed: no new consumers will re-order it, immediately cleans it.
    disposeEntry(entry);
    logger.lifecycle.info("v4 stale workspace connection disposed", {
      event: "v4.workspace_connection.stale_disposed",
      key: entry.key,
      module: "ui.v4.workspace_connection_registry",
      refCount: 0,
      status: "completed",
    });
    return;
  }
  // Closed pane ≠ stoped session: Delayed withdrawal, re-building during the anti-trembling setting/withdrawal .
  entry.keepWarmTimer = setTimeout(() => {
    if (registry.get(entry.key) === entry) {
      registry.delete(entry.key);
    }
    entry.layer.dispose();
    logger.lifecycle.info("v4 workspace connection keep-warm expired", {
      event: "v4.workspace_connection.keep_warm_expired",
      key: entry.key,
      module: "ui.v4.workspace_connection_registry",
      refCount: 0,
      status: "completed",
    });
  }, WORKSPACE_CONNECTION_KEEP_WARM_MS);
  // Keep-warm is opportunistic: it never keeps a Node process (tests, headless renderers) alive.
  (entry.keepWarmTimer as { unref?: () => void }).unref?.();
  logger.lifecycle.info("v4 workspace connection lease released", {
    event: "v4.workspace_connection.release",
    keepWarmMs: WORKSPACE_CONNECTION_KEEP_WARM_MS,
    key: entry.key,
    module: "ui.v4.workspace_connection_registry",
    refCount: 0,
    status: "keep_warm",
  });
}

/**
 * take/Build some endpoint+workspace The Sharing conversation the connection, refCount++.
 * agentService by the calling party ( V4PaneConversationProvider by useWorkspaceServicesResolution)to analyze;
 * The calling is only local-ready / remote-ready Time to enter this level. remote-waiting I will not break the agent
 * create registry entry, At the same time, it is prohibited base services or for pane Another independence runtime.
 */
export function acquireWorkspaceConnection(
  scope: WorkspaceConnectionScope,
  agentService: WorkspaceConnectionAgentService,
  createLocalMediaPreviewUrl?: (path: string) => string,
): WorkspaceConnectionLease {
  const key = buildWorkspaceConnectionKey(scope);
  const existing = registry.get(key);
  const incomingServiceGeneration = remoteAgentServiceGeneration(agentService);
  const isRemote =
    (scope.remoteSessionId ?? LOCAL_WORKSPACE_CONNECTION_ENDPOINT) !==
    LOCAL_WORKSPACE_CONNECTION_ENDPOINT;
  let entry: RegistryEntry;
  if (existing && (existing.agentService === agentService || isRemote)) {
    existing.refCount += 1;
    if (existing.keepWarmTimer !== null) {
      clearTimeout(existing.keepWarmTimer);
      existing.keepWarmTimer = null;
    }
    entry = existing;
    logger.lifecycle.info("v4 workspace connection reused", {
      event: "v4.workspace_connection.reused",
      isRemote,
      key,
      module: "ui.v4.workspace_connection_registry",
      refCount: entry.refCount,
      serviceGeneration: incomingServiceGeneration,
      status: "completed",
    });
  } else {
    if (existing) {
      // local __base__ service Replacement: The old article fails to be removed;
      // No one holds the place immediately, and someone holds it from the end release the place.
      registry.delete(key);
      existing.stale = true;
      if (existing.refCount <= 0) {
        disposeEntry(existing);
      }
    }
    const initialTransport = createAgentConversationTransport(agentService, {
      workspacePath: scope.workspacePath,
      ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
      ...(createLocalMediaPreviewUrl ? { createLocalMediaPreviewUrl } : {}),
    });
    const replaceableTransport = isRemote
      ? new ReplaceableConversationTransport(initialTransport)
      : null;
    const transport = replaceableTransport ?? initialTransport;
    entry = {
      key,
      agentService,
      agentServiceGeneration: incomingServiceGeneration,
      transport,
      replaceableTransport,
      layer: new SessionDataLayer({ transport }),
      refCount: 1,
      keepWarmTimer: null,
      stale: false,
    };
    registry.set(key, entry);
    logger.lifecycle.info("v4 workspace connection created", {
      event: "v4.workspace_connection.created",
      isRemote,
      key,
      module: "ui.v4.workspace_connection_registry",
      refCount: 1,
      serviceGeneration: incomingServiceGeneration,
      status: "completed",
    });
  }

  let released = false;
  return {
    layer: entry.layer,
    transport: entry.transport,
    activateRemoteService: () => {
      if (
        released ||
        !isRemote ||
        entry.stale ||
        entry.agentService === agentService ||
        incomingServiceGeneration <= entry.agentServiceGeneration
      ) {
        return;
      }
      // acquire will be React render If it is synchronized here replace, will be
      // runtimeRestart listener Updated outside store and start RPC. Only the candidate is hired service,
      // by Provider in commit Stage is activated and at the same time generation Single direction change.
      if (!entry.replaceableTransport) {
        throw new Error("remote conversation registry Lack of modification transport");
      }
      entry.agentService = agentService;
      entry.agentServiceGeneration = incomingServiceGeneration;
      entry.replaceableTransport.replace(
        createAgentConversationTransport(agentService, {
          workspacePath: scope.workspacePath,
          ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
        }),
      );
    },
    release: () => {
      if (released) return;
      released = true;
      releaseEntry(entry);
    },
  };
}
