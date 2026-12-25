import { admitTaskRead, deleteIdleSessionTree, listSessionDeletionTree, listSessionTree, liveSessionTreeOwners } from "./repositories/session-deletion-admission.js";
import { listLinkedArtifacts } from "./repositories/session-artifact-links.js";
import { finishFileCleanup } from "./repositories/session-file-cleanup.js";
import { purgeSessionTree, tryCheckpointWal } from "./repositories/session-purge.js";
import type { ClaimLegacySessionWorkspaceInput, RepairLegacyRemoteSessionWorkspaceInput, RepairRemoteSessionPathsInput, ListSessionsInput, MessageId, MessageInfo, MessagePart, MessageWithParts, PartId, SessionEntryInfo, SessionEntryType, SessionId, SessionInfo, SessionInputDelivery, SessionInputRecord, SessionInputStatus, SessionStorePort, SessionTreeDeletionResult, TaskFileCleanupRequest, TodoItem, UpdateSessionInput } from "@orvlet/contracts";
import { ensureStorageKey } from "./content-cipher.js";
import * as permissionFullAccessRepository from "./repositories/permission-full-access.js";
import * as messageRepository from "./repositories/messages.js";
import * as sessionEntryRepository from "./repositories/session-entries.js";
import * as sessionInputRepository from "./repositories/session-inputs.js";
import * as sessionRepository from "./repositories/sessions.js";
import * as todoRepository from "./repositories/todos.js";
import { SqliteSessionImports } from "./sqlite-session-imports.js";

export abstract class SqliteSessionMessages extends SqliteSessionImports {
  async moveSessionWorkspace(input: import("@orvlet/shared/task-workspace-move").TaskWorkspaceMoveParams & { projectId: string }): Promise<void> {
    return this.connectionAdmission.run(async () => {
      this.throwBeforeWrite();
      this.db.exec("begin immediate");
      try {
        const session = sessionRepository.getSession(this.db, input.taskId as SessionId);
        const key = (value: { workspacePath: string; workspaceIdentity?: string }) => value.workspaceIdentity?.trim() || value.workspacePath;
        const currentKey = session?.workspaceID?.trim() || session?.directory;
        if (!session || session.parentID || session.time.archived || !["interactive", "fork"].includes(session.taskType)) throw new Error("Only a saved, unarchived independent task can move.");
        if (listSessionTree(this.db, input.taskId).length !== 1) throw new Error("A task with linked child sessions cannot move.");
        if (liveSessionTreeOwners(this.db, input.taskId, this.taskConnectionToken).length > 0) throw new Error("The task is open in another writer. Close that client before moving it.");
        if (currentKey === key(input.destination) && session.directory === input.destination.workspacePath) {
          this.db.exec("commit");
          return;
        }
        if (currentKey !== key(input.source) || session.directory !== input.source.workspacePath) throw new Error("The source workspace binding is stale.");
        this.db.prepare("update session set project_id=?, workspace_id=?, directory=?, path=?, permission='[]', time_updated=? where id=?")
          .run(input.projectId, input.destination.workspaceIdentity ?? null, input.destination.workspacePath, input.destination.workspacePath, Date.now(), input.taskId);
        this.db.exec("commit");
      } catch (error) { this.db.exec("rollback"); throw error; }
    });
  }

  async updateSession(input: UpdateSessionInput): Promise<SessionInfo> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      this.throwBeforeWrite();
      return sessionRepository.updateSession(this.db, input);
    });
  }

  /** Temporary chats only (specs/temporary-chat.md): hard-deletes the session tree and its rows. */
  async purgeTemporarySession(sessionID: SessionId, options?: { storageRoot: string }): Promise<{ sessionIds: string[]; fileCleanupToken?: string }> {
    return this.connectionAdmission.run(async () => {
      this.throwBeforeWrite();
      const { sessionIds, fileCleanupToken } = purgeSessionTree(this.db, sessionID, options);
      return { sessionIds, ...(fileCleanupToken ? { fileCleanupToken } : {}) };
    });
  }

  async finishSessionFileCleanup(sessionID: SessionId, fileCleanupToken: string): Promise<void> {
    return this.connectionAdmission.run(async () => {
      this.throwBeforeWrite();
      finishFileCleanup(this.db, sessionID, fileCleanupToken);
    });
  }

  async deleteIdleSessionTree(sessionID: SessionId): Promise<{ sessionIds: string[] }> {
    return this.connectionAdmission.run(async () => {
      this.throwBeforeWrite();
      return deleteIdleSessionTree(this.db, sessionID);
    });
  }

  async deleteOwnedSessionTree(
    sessionID: SessionId,
    options: { workspaceId?: string; fileCleanup?: TaskFileCleanupRequest },
  ): Promise<SessionTreeDeletionResult> {
    return this.connectionAdmission.run(async () => {
      this.throwBeforeWrite();
      const deleted = deleteIdleSessionTree(this.db, sessionID, {
        ownToken: this.taskConnectionToken,
        fileCleanup: options.fileCleanup,
        ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
      });
      // secure_delete is on for this connection, so the freed pages were zeroed; the checkpoint moves
      // them into the main file and truncates the log, which still held the deleted rows.
      const walCleared = tryCheckpointWal(this.db);
      // Files a surviving fork still links stay (specs/task-history-deletion.md, "Forks"); when the
      // links cannot be read, every artifact file is kept rather than breaking a fork.
      return { ...deleted, walCleared, ...(await this.readLinkedArtifacts(deleted.sessionIds)) };
    });
  }

  async listSessionTree(sessionID: SessionId): Promise<string[]> {
    return this.connectionAdmission.run(async () => listSessionTree(this.db, sessionID));
  }

  async listSessionDeletionTree(sessionID: SessionId): Promise<string[]> {
    return this.connectionAdmission.run(async () => listSessionDeletionTree(this.db, sessionID));
  }

  async listLinkedArtifacts(sessionIds: readonly string[]): Promise<Pick<SessionTreeDeletionResult, "linkedArtifacts" | "linkedArtifactsUnknown">> {
    return this.connectionAdmission.run(async () => this.readLinkedArtifacts(sessionIds));
  }

  private async readLinkedArtifacts(sessionIds: readonly string[]): Promise<Pick<SessionTreeDeletionResult, "linkedArtifacts" | "linkedArtifactsUnknown">> {
    try {
      await ensureStorageKey(this.db);
      return { linkedArtifacts: listLinkedArtifacts(this.db, sessionIds) };
    } catch {
      return { linkedArtifactsUnknown: true };
    }
  }

  async liveSessionOwners(sessionID: SessionId): Promise<number[]> {
    return this.connectionAdmission.run(async () => liveSessionTreeOwners(this.db, sessionID, this.taskConnectionToken));
  }

  async getSession(sessionID: SessionId): Promise<SessionInfo | null> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      // Inspection does not claim a writer lease. Live session opens still register ownership.
      if (!this.readOnly) admitTaskRead(this.db, sessionID, this.taskConnectionToken);
      return sessionRepository.getSession(this.db, sessionID);
    });
  }

  async listSessions(input: ListSessionsInput = {}): Promise<SessionInfo[]> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      return sessionRepository.listSessions(this.db, input);
    });
  }

  async claimLegacySessionWorkspace(input: ClaimLegacySessionWorkspaceInput): Promise<number> {
    return this.connectionAdmission.run(async () => {
      this.throwBeforeWrite();
      return sessionRepository.claimLegacySessionWorkspace(this.db, input);
    });
  }

  async repairLegacyRemoteSessionWorkspace(
    input: RepairLegacyRemoteSessionWorkspaceInput,
  ): Promise<boolean> {
    return this.connectionAdmission.run(async () => {
      this.throwBeforeWrite();
      return sessionRepository.repairLegacyRemoteSessionWorkspace(this.db, input);
    });
  }

  async repairRemoteSessionPaths(input: RepairRemoteSessionPathsInput): Promise<boolean> {
    return this.connectionAdmission.run(async () => {
      this.throwBeforeWrite();
      return sessionRepository.repairRemoteSessionPaths(this.db, input);
    });
  }

  async saveMessage(
    input: MessageInfo,
    copyFrom?: Parameters<SessionStorePort["saveMessage"]>[1],
  ): Promise<void> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      this.throwBeforeWrite();
      return messageRepository.saveMessage(this.db, input, copyFrom);
    });
  }

  async removeMessage(input: { sessionID: SessionId; messageID: MessageId }): Promise<void> {
    return this.connectionAdmission.run(async () => {
      this.throwBeforeWrite();
      return messageRepository.removeMessage(this.db, input);
    });
  }

  async savePart(
    input: MessagePart,
    copyFrom?: Parameters<SessionStorePort["savePart"]>[1],
  ): Promise<void> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      this.throwBeforeWrite();
      return messageRepository.savePart(this.db, input, copyFrom);
    });
  }

  async removePart(input: {
    sessionID: SessionId;
    messageID: MessageId;
    partID: PartId;
  }): Promise<void> {
    return this.connectionAdmission.run(async () => {
      this.throwBeforeWrite();
      return messageRepository.removePart(this.db, input);
    });
  }

  async messageWithParts(input: {
    sessionID: SessionId;
    messageID: MessageId;
  }): Promise<MessageWithParts | null> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      return messageRepository.messageWithParts(this.db, input);
    });
  }

  async messages(input: { sessionID: SessionId }): Promise<MessageWithParts[]> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      return messageRepository.messages(this.db, input);
    });
  }

  async saveSessionEntry(input: SessionEntryInfo): Promise<void> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      this.throwBeforeWrite();
      return sessionEntryRepository.saveSessionEntry(this.db, input);
    });
  }

  async appendSessionEntryOnce(
    input: Parameters<NonNullable<SessionStorePort["appendSessionEntryOnce"]>>[0],
    preparation: Parameters<NonNullable<SessionStorePort["appendSessionEntryOnce"]>>[1],
  ): Promise<boolean> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      this.throwBeforeWrite();
      preparation.assertCurrent();
      // No await separates the current-owner guard from synchronous immutable SQL.
      return sessionEntryRepository.appendSessionEntryOnce(this.db, input);
    });
  }

  async sessionEntries(input: {
    sessionID: SessionId;
    type?: SessionEntryType | string;
  }): Promise<SessionEntryInfo[]> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      return sessionEntryRepository.sessionEntries(this.db, input);
    });
  }

  // ── session_input Accounting──

  async saveSessionInput(input: {
    id: string;
    sessionID: SessionId;
    kind: string;
    delivery: SessionInputDelivery;
    payload: { text: string; [key: string]: unknown };
  }): Promise<void> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      this.throwBeforeWrite();
      return sessionInputRepository.saveSessionInput(this.db, input);
    });
  }

  async commitPermissionFullAccess(
    input: Parameters<NonNullable<SessionStorePort["commitPermissionFullAccess"]>>[0],
  ): Promise<void> {
    return this.connectionAdmission.run(async () => {
      this.throwBeforeWrite();
      return permissionFullAccessRepository.commitPermissionFullAccess(this.db, input);
    });
  }

  async updateSessionInputs(
    input: Parameters<NonNullable<SessionStorePort["updateSessionInputs"]>>[0],
  ): Promise<void> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      this.throwBeforeWrite();
      return sessionInputRepository.updateSessionInputs(this.db, input);
    });
  }

  async promoteSessionInput(input: {
    id: string;
    sessionID: SessionId;
    message: MessageInfo;
    parts: MessagePart[];
  }): Promise<void> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      this.throwBeforeWrite();
      return sessionInputRepository.promoteSessionInput(this.db, input);
    });
  }

  async markSessionInputPromoted(input: {
    id: string;
    sessionID: SessionId;
    promotedMessageID: MessageId;
  }): Promise<void> {
    return this.connectionAdmission.run(async () => {
      this.throwBeforeWrite();
      return sessionInputRepository.markSessionInputPromoted(this.db, input);
    });
  }

  async settleSessionInput(input: {
    id: string;
    sessionID: SessionId;
    status: "cancelled" | "discarded" | "failed";
    reason?: string;
  }): Promise<void> {
    return this.connectionAdmission.run(async () => {
      this.throwBeforeWrite();
      return sessionInputRepository.settleSessionInput(this.db, input);
    });
  }

  async listSessionInputs(input: {
    sessionID: SessionId;
    status?: SessionInputStatus;
  }): Promise<SessionInputRecord[]> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      return sessionInputRepository.listSessionInputs(this.db, input);
    });
  }

  async getSessionInputById(id: string): Promise<SessionInputRecord | null> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      return sessionInputRepository.getSessionInputById(this.db, id);
    });
  }

  async readTodos(input: { sessionID: SessionId }): Promise<TodoItem[]> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      return todoRepository.readTodos(this.db, input);
    });
  }

  async updateTodos(input: { sessionID: SessionId; todos: TodoItem[] }): Promise<void> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      this.throwBeforeWrite();
      return todoRepository.updateTodos(this.db, input);
    });
  }

}
