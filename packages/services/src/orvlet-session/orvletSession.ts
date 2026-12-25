import { ServiceChannels } from "@orvlet/shared";
import type {
  TraceId,
  OrvletAgentMcpServer,
  OrvletDeliveryKind,
  OrvletMessageWithParts,
  ModelSelection,
  OrvletPermissionRequestParams,
  OrvletUserInputRequestParams,
  OrvletUserInputResponse,
  OrvletSessionInfo,
  OrvletSessionImportHistory,
  OrvletSessionEvent,
  OrvletSessionMode,
  OrvletSessionPersistence,
  OrvletSessionStateSnapshot,
  OrvletStateUpdatedNotification,
  OrvletWorkspacePresentation,
} from "@orvlet/shared";
import { createServiceDescriptor } from "#src/descriptors.js";

export interface OrvletSessionWorkspaceTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

export type OrvletSessionReadWorkspacePresentationParams = OrvletSessionWorkspaceTarget;

export interface OrvletTaskTarget extends OrvletSessionWorkspaceTarget {
  sessionId: string;
}

export interface OrvletSessionCreateParams extends OrvletSessionWorkspaceTarget {
  /** Pre-allocation is used only for transaction import IDs; normal sessions continue to be allocated by the Agent. */
  sessionId?: string;
  sessionTraceId?: TraceId;
  parentSessionId?: string;
  mode?: OrvletSessionMode;
  model?: ModelSelection;
  persistence?: OrvletSessionPersistence;
  thoughtLevel?: string;
  mcpServers?: OrvletAgentMcpServer[];
  importedHistory?: OrvletSessionImportHistory;
}

export interface OrvletSessionResumeParams extends OrvletTaskTarget {
  model?: ModelSelection;
  thoughtLevel?: string;
  mcpServers?: OrvletAgentMcpServer[];
  /**
   * The default broadcast on resume takes a history snapshot and lets it shadow the subscriber's initial request snapshot.
   * Sending a continuation before the runtime pre-restore turns it off, preventing the old terminal stream from overwriting the new input mode already started locally.
   */
  broadcastSnapshot?: boolean;
}

export interface OrvletSessionListParams extends OrvletSessionWorkspaceTarget {
  includeArchived?: boolean;
  limit?: number;
}

export interface OrvletSessionReadParams extends OrvletTaskTarget {
  deliveryKind?: OrvletDeliveryKind;
  messageLimit?: number;
  afterSeq?: number;
}

export interface OrvletSessionMessagesParams extends OrvletTaskTarget {
  afterMessageId?: string;
  limit?: number;
}

export interface OrvletSessionEventsParams extends OrvletTaskTarget {
  afterSeq?: number;
  limit?: number;
}

export interface OrvletSessionSetModelParams extends OrvletTaskTarget {
  model: ModelSelection;
  expectedRevision?: number;
  persistAsWorkspaceLastUsed?: boolean;
}

export interface OrvletSessionSetThoughtLevelParams extends OrvletTaskTarget {
  thoughtLevel?: string;
  expectedRevision?: number;
  persistAsWorkspaceLastUsed?: boolean;
}

export interface OrvletSessionSetModeParams extends OrvletTaskTarget {
  mode: OrvletSessionMode;
  expectedRevision?: number;
}

export interface OrvletSessionSubscribeParams extends OrvletTaskTarget {
  deliveryKind: OrvletDeliveryKind;
  afterSeq?: number;
  includeSnapshot?: boolean;
  eventCoalescing?: {
    mode: "background-summary";
    intervalMs?: number;
  };
}

export type OrvletSessionServiceEvent =
  | { type: "session.event"; event: OrvletSessionEvent }
  | { type: "state.updated"; notification: OrvletStateUpdatedNotification }
  | { type: "permission.request"; request: OrvletPermissionRequestParams }
  | { type: "userInput.request"; request: OrvletUserInputRequestParams }
  | {
      type: "userInput.response";
      requestId: string;
      response: OrvletUserInputResponse;
    }
  | { type: "snapshot"; snapshot: OrvletSessionStateSnapshot };

export interface OrvletSessionInitializeResult {
  available: boolean;
  workspaceKey: string;
  protocolName?: string;
  protocolVersion?: number;
  transportKind?: "stdio" | "websocket";
  reason?: string;
  reasonCode?: "provider_not_ready";
}

export interface OrvletSessionWorkspaceRuntimeIdentity {
  generation: number;
  identity: string;
  processId?: number;
  workspaceKey: string;
}

export interface IOrvletSessionService {
  initializeWorkspace(params: OrvletSessionWorkspaceTarget): Promise<OrvletSessionInitializeResult>;
  getWorkspaceRuntimeIdentity(
    params: OrvletSessionWorkspaceTarget,
  ): Promise<OrvletSessionWorkspaceRuntimeIdentity>;
  readWorkspacePresentation(
    params: OrvletSessionReadWorkspacePresentationParams,
  ): Promise<OrvletWorkspacePresentation>;
  createSession(params: OrvletSessionCreateParams): Promise<OrvletSessionStateSnapshot>;
  resumeSession(params: OrvletSessionResumeParams): Promise<OrvletSessionStateSnapshot>;
  listSessions(params: OrvletSessionListParams): Promise<OrvletSessionInfo[]>;
  readSession(params: OrvletSessionReadParams): Promise<OrvletSessionStateSnapshot>;
  readSessionMessages(params: OrvletSessionMessagesParams): Promise<OrvletMessageWithParts[]>;
  readSessionEvents(params: OrvletSessionEventsParams): Promise<OrvletSessionEvent[]>;
  promoteDeferredDraftSession(params: OrvletTaskTarget): Promise<void>;
  closeSession(params: OrvletTaskTarget): Promise<void>;
  closeDeferredDraftSession(params: OrvletTaskTarget): Promise<boolean>;
  setModel(params: OrvletSessionSetModelParams): Promise<OrvletSessionStateSnapshot>;
  setThoughtLevel(params: OrvletSessionSetThoughtLevelParams): Promise<OrvletSessionStateSnapshot>;
  setMode(params: OrvletSessionSetModeParams): Promise<OrvletSessionStateSnapshot>;
  // renderer subscribes to agentService's conversation/sessions-index channel.
}

export const IOrvletSessionService = createServiceDescriptor<IOrvletSessionService>(
  ServiceChannels.OrvletSession,
);
