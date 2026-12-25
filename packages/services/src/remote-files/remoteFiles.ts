// Remote Files service contract (specs/remote-files.md). Owned by the window's Local Host.
import type { Event } from "@orvlet/rpc";
import {
  ServiceChannels,
  type BatchRenamePreviewItem,
  type BatchRenameRule,
  type MoshAvailability,
  type PortableProfilesBundle,
  type PortForwardRequest,
  type PortForwardView,
  type PublishingMapping,
  type PublishQueueItem,
  type RemoteFileEntry,
  type RemoteFilesEndpoint,
  type RemoteFilesEndpointInput,
  type RemoteFilesSessionView,
  type RemoteShellMultiplexer,
  type RemoteShellTransport,
  type RemoteShellStatus,
  type SshConfirmedHostKey,
  type SyncJob,
  type SyncJobInput,
  type SyncOptions,
  type SyncPlanView,
  type SyncRunResult,
  type TransferConflictPolicy,
  type TransferView,
} from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

/** `sessionId: null` addresses this Mac's file system. */
export interface RemoteFilesPathRequest {
  sessionId: string | null;
  path: string;
}

export interface IRemoteFilesService {
  listEndpoints(): Promise<RemoteFilesEndpoint[]>;
  saveEndpoint(input: RemoteFilesEndpointInput): Promise<RemoteFilesEndpoint>;
  removeEndpoint(params: { endpointId: string }): Promise<void>;

  /**
   * Connects to an endpoint. An unknown or changed SSH host key rejects with the host key error
   * message (specs/ssh-host-key-verification.md); retry with the user's confirmed fingerprint.
   */
  connect(params: {
    endpointId: string;
    password?: string;
    confirmedHostKeys?: SshConfirmedHostKey[];
  }): Promise<RemoteFilesSessionView>;
  disconnect(params: { sessionId: string }): Promise<void>;
  listSessions(): Promise<RemoteFilesSessionView[]>;
  readonly onDidChangeSessions: Event<RemoteFilesSessionView[]>;

  /** A shell on the connected SFTP server, using its verified SSH session to bootstrap SSH or Mosh. */
  openShell(params: { sessionId: string; cols: number; rows: number; cwd?: string; persistent?: boolean; trackDirectory?: boolean; transport?: RemoteShellTransport }): Promise<{ id: string; multiplexer: RemoteShellMultiplexer; transport: RemoteShellTransport }>;
  writeShell(params: { id: string; data: string }): Promise<void>;
  resizeShell(params: { id: string; cols: number; rows: number }): Promise<void>;
  closeShell(params: { id: string }): Promise<void>;
  /** Types `cd` into the shell only while it is at its prompt. */
  changeShellDirectory(params: { id: string; path: string }): Promise<{ sent: boolean }>;
  onDynamicShellData(id: string): Event<string>;
  onDynamicShellExit(id: string): Event<number>;
  onDynamicShellCwd(id: string): Event<string>;
  onDynamicShellStatus(id: string): Event<RemoteShellStatus>;

  homePath(params: { sessionId: string | null }): Promise<string>;
  /** Check Mosh: whether mosh-client is on this Mac and mosh-server is on the server. */
  moshAvailability(params: { sessionId: string }): Promise<MoshAvailability>;
  listDirectory(params: RemoteFilesPathRequest): Promise<RemoteFileEntry[]>;
  makeDirectory(params: RemoteFilesPathRequest): Promise<void>;
  /** Local: moves to Orvlet's trash and returns its path. Remote: permanent. */
  deleteEntry(params: RemoteFilesPathRequest): Promise<{ trashPath?: string }>;
  renameEntry(params: { sessionId: string | null; from: string; to: string }): Promise<void>;

  enqueueTransfer(params: {
    sessionId: string;
    direction: "upload" | "download";
    /** Upload: local sources; download: remote sources. */
    sources: string[];
    /** Upload: remote folder; download: local folder. */
    destinationFolder: string;
    conflict: TransferConflictPolicy;
  }): Promise<TransferView[]>;
  listTransfers(): Promise<TransferView[]>;
  cancelTransfer(params: { transferId: string }): Promise<void>;
  /** Re-queues a failed or cancelled transfer; files already finished are not copied again. */
  retryTransfer(params: { transferId: string }): Promise<TransferView>;
  clearFinishedTransfers(): Promise<void>;
  readonly onDidChangeTransfers: Event<TransferView[]>;

  /** `sessionId: null` compares two local folders. */
  previewSync(params: { sessionId: string | null; localRoot: string; remoteRoot: string; options: SyncOptions }): Promise<SyncPlanView>;
  applySync(params: { planId: string }): Promise<SyncRunResult>;

  listSyncJobs(): Promise<SyncJob[]>;
  saveSyncJob(input: SyncJobInput): Promise<SyncJob>;
  removeSyncJob(params: { jobId: string }): Promise<void>;
  /** Runs a job now (needs a connected session for its endpoint, or connects with a key/agent). */
  runSyncJob(params: { jobId: string; password?: string }): Promise<SyncRunResult>;
  readonly onDidChangeSyncJobs: Event<SyncJob[]>;

  getPublishingMapping(params: { workspaceKey: string }): Promise<PublishingMapping | null>;
  setPublishingMapping(params: { mapping: PublishingMapping | null; workspaceKey: string }): Promise<void>;
  /** Needs a connected session for the mapping's endpoint. */
  listPublishQueue(params: { workspaceKey: string; sessionId: string }): Promise<PublishQueueItem[]>;
  publish(params: { workspaceKey: string; sessionId: string; paths: string[] }): Promise<SyncRunResult>;

  previewBatchRename(params: { sessionId: string | null; folder: string; names: string[]; rule: BatchRenameRule }): Promise<{ items: BatchRenamePreviewItem[]; error?: string }>;
  applyBatchRename(params: { sessionId: string | null; folder: string; names: string[]; rule: BatchRenameRule }): Promise<{ renamed: number }>;

  startPortForward(request: PortForwardRequest): Promise<PortForwardView>;
  stopPortForward(params: { forwardId: string }): Promise<void>;
  listPortForwards(): Promise<PortForwardView[]>;
  readonly onDidChangePortForwards: Event<PortForwardView[]>;

  /** Encrypts when `password` is given (then `passwords` are included); never writes plaintext secrets. */
  exportProfiles(params: { endpointIds: string[]; password?: string; passwords?: Record<string, string> }): Promise<PortableProfilesBundle>;
  /** Decrypts/validates a bundle without saving anything. */
  readProfiles(params: { bundle?: unknown; path?: string; password?: string }): Promise<{ endpoints: RemoteFilesEndpoint[]; passwords: Record<string, string> }>;
  /** Adds endpoints (copies on id clash); returns the old → new id map. */
  importProfiles(params: { endpoints: RemoteFilesEndpoint[] }): Promise<{ added: RemoteFilesEndpoint[]; idMap: Record<string, string> }>;
}

export const IRemoteFilesService = createServiceDescriptor<IRemoteFilesService>(ServiceChannels.RemoteFiles);
