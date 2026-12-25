import type {
  FileDiff,
  SessionRevert,
  SessionTaskType,
  SessionTitleSource,
} from "./session-store-identities.js";
import type {
  MessageId,
  ProjectId,
  SessionId,
  TraceId,
  WorkspaceId,
} from "./shared.js";
import type { PermissionRuleset } from "./permission.port.js";

/**
 * How a session was started (specs/composer-resume-session.md): `app` for the desktop/web Host,
 * `cli` for a terminal `orvlet` process. Stored once at creation; absent on old rows reads as `app`.
 */
export type SessionOrigin = "app" | "cli";

export interface SessionInfo {
  id: SessionId;
  projectID: ProjectId;
  workspaceID?: WorkspaceId;
  parentID?: SessionId;
  traceID?: TraceId;
  /** Absent on records written before migration 0010; readers treat that as `app`. */
  origin?: SessionOrigin;
  taskType: SessionTaskType;
  slug: string;
  directory: string;
  path?: string;
  title: string;
  titleSource?: SessionTitleSource;
  titleMessageID?: MessageId;
  version: string;
  summaryAdditions?: number;
  summaryDeletions?: number;
  summaryFiles?: number;
  summaryDiffs?: FileDiff[];
  revert?: SessionRevert;
  permission?: PermissionRuleset;
  time: {
    created: number;
    updated: number;
    titleUpdated?: number;
    compacting?: number;
    archived?: number;
  };
}

export interface CreateSessionInput {
  id: SessionId;
  projectID: ProjectId;
  workspaceID?: WorkspaceId;
  parentID?: SessionId;
  traceID?: TraceId;
  /** Absent means `app`; the terminal CLI entry points pass `cli`. */
  origin?: SessionOrigin;
  taskType?: SessionTaskType;
  slug: string;
  directory: string;
  path?: string;
  title: string;
  titleSource?: SessionTitleSource;
  titleMessageID?: MessageId;
  version: string;
  permission?: PermissionRuleset;
  time?: {
    created?: number;
    updated?: number;
  };
}

/** v4 stable fork resolver: fixed objective output turn segment. */
export interface StableForkTargetMetadata {
  productTurnId: string;
  transcriptTurnId: string;
  orderedMessageIds: string[];
  boundaryMessageId: string;
}

/** and the child session facts, like the cooperative commands. */
export interface ForkChildSessionMetadata {
  parentSessionId: string;
  sourceCommandId: string;
  forkTarget: StableForkTargetMetadata;
}

export type ForkCommandResult =
  | { type: "forkAssistant"; sessionId: string }
  | { type: "createSelectionSideSession"; sessionId: string }
  | { type: "editUserQuery"; disposition: "fork"; sessionId: string };

/**
 * Conversation fork submission is a single atomic load. Core does the remap fully in memory; the adapter makes no business decisions;
 * only child/copy/goal/entries/input/parent command facts are guaranteed all-or-nothing.
 */
/** The existing storage owner holds writer admission across already-approved workspace effects. */
export interface ForkCommitPreparation {
  /** No nested storage writes or new command admission. Honor the bounded preparation signal and await all started effects before settling. */
  prepare: (signal: AbortSignal) => Promise<void>;
  /** Invoked before transaction rollback, while writer admission still excludes other fork commits. */
  rollback: () => Promise<void>;
}
/** The disposition is transient command outcome metadata, never a persisted session field. */
export type ForkCommitResult = SessionInfo & { commitDisposition: "committed" | "replayed" };

export interface UpdateSessionInput {
  id: SessionId;
  directory?: string;
  path?: string | null;
  timeUpdated?: number;
  title?: string;
  titleSource?: SessionTitleSource;
  titleMessageID?: MessageId | null;
  expectedTitleSources?: readonly SessionTitleSource[];
  summary?: {
    additions?: number;
    deletions?: number;
    files?: number;
    diffs?: FileDiff[];
  } | null;
  revert?: SessionRevert | null;
  permission?: PermissionRuleset | null;
  timeCompacting?: number | null;
  timeArchived?: number | null;
}

export interface ListSessionsInput {
  /** Exact immutable runtime creation trace; never a title/model/path search. */
  traceID?: TraceId;
  projectID?: ProjectId;
  /** undefined = Not to identity Filtered by; null = Only local/legacy empty identity; The string = accurately workspace identity. */
  workspaceID?: WorkspaceId | null;
  directory?: string;
  path?: string;
  roots?: boolean;
  taskTypes?: SessionTaskType[];
  includeArchived?: boolean;
  limit?: number;
}

export interface ClaimLegacySessionWorkspaceInput {
  sessionIDs: SessionId[];
  directory: string;
  workspaceID: WorkspaceId;
}

export interface RepairLegacyRemoteSessionWorkspaceInput {
  sessionID: SessionId;
  projectID: ProjectId;
  legacyWorkspaceDirectory: string;
  workspaceID: WorkspaceId;
  workspacePath: string;
}

export interface RepairRemoteSessionPathsInput {
  sessionID: SessionId;
  workspaceID: WorkspaceId;
  expectedDirectory: string;
  expectedPath: string | null;
  directory: string;
  path: string | null;
  timeUpdated: number;
}
