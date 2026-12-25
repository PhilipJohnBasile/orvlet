// Composer edit-mode contract (specs/queued-prompts.md, row 3324): isolated in-memory editScope,
// authoritative queue editLock ownership, and non-escalating queue config propagation.
import type { ModelSelection } from "@orvlet/shared";
import type {
  AttachmentRef,
  QueueItem,
  SubmissionMode,
} from "@orvlet/shared/orvlet-protocol-v4";

/** Edit-scope drafts live strictly in renderer memory and never persist to localStorage. */
export const COMPOSER_EDIT_SCOPE_MARKER = "::composer-edit:";

export function isComposerEditScopeId(scopeId: string): boolean {
  return scopeId.includes(COMPOSER_EDIT_SCOPE_MARKER);
}

export function composerEditSessionKey(workspaceKey: string, sessionId: string): string {
  return `${workspaceKey}\0${sessionId}`;
}

export type ComposerEditTarget =
  | { kind: "userQuery"; rowId: number; entityId: string }
  | { kind: "queueItem"; queueItemId: string };

export type ComposerEditInvalidReason = "notLatest" | "queueItemRemoved" | "editLockLost";

export interface ComposerEditWorkspaceRewind {
  enabled: boolean;
  reason: string;
}

export interface QueueItemEditLock {
  editorId: string;
  leaseId?: string;
  expiresAt?: number;
  lockedAt?: number;
}

export type QueueItemWithEditLock = Omit<QueueItem, "editLock"> & {
  editLock?: QueueItemEditLock | null;
};

export interface ComposerEditDraftConfig {
  mode?: SubmissionMode;
  planEnabled?: boolean;
  modelSelection?: ModelSelection;
}

export interface IsolatedEditScopeDraft {
  scopeId: string;
  text: string;
  attachments: readonly AttachmentRef[];
  config: ComposerEditDraftConfig;
  updatedAt: number;
}

export interface ComposerEditSession {
  target: ComposerEditTarget;
  /** Dedicated in-memory editScope so normal unsent drafts remain untouched. */
  scopeId: string;
  inputKind: "sendText" | "sendGoalCommand";
  /** Initial text loaded into edit mode for dirty comparison. */
  loadedText: string;
  /** True once the authoritative projection confirms this editor owns the queue lock. */
  lockConfirmed: boolean;
  leaseId?: string;
  leaseProof?: string;
  workspaceRewind?: ComposerEditWorkspaceRewind;
  /** Incremented whenever the user clicks an actively edited row to focus the composer. */
  focusRequest: number;
}

export function readQueueItemEditLock(
  item: QueueItem | QueueItemWithEditLock,
  overrideLocks?: Readonly<Record<string, QueueItemEditLock | undefined>>,
): QueueItemEditLock | null {
  const fromOverride = overrideLocks?.[item.queueItemId];
  if (fromOverride?.editorId) return fromOverride;
  const embedded = (item as QueueItemWithEditLock).editLock;
  return embedded?.editorId ? embedded : null;
}
