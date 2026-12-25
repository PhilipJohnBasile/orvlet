import type { CollaborationMode, FileDiff, InputHistoryAttachment, InputHistoryEntry, InputHistoryKind, PermissionRuleset, ProjectId, SessionId, SessionRevert } from "@orvlet/contracts";
import { ensureStorageKey } from "./content-cipher.js";
import * as inputHistoryRepository from "./repositories/input-history.js";
import * as localSettingsRepository from "./repositories/local-settings.js";
import * as sessionRepository from "./repositories/sessions.js";
import { SqliteSessionTargets } from "./sqlite-session-targets.js";

export abstract class SqliteSessionPreferences extends SqliteSessionTargets {
  async recordInputHistory(input: {
    projectID: ProjectId;
    sessionID?: SessionId;
    text: string;
    attachments?: InputHistoryAttachment[];
    kind: InputHistoryKind;
    maxBytes?: number;
    time?: { created?: number };
  }): Promise<InputHistoryEntry | null> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      return inputHistoryRepository.recordInputHistory(this.db, input);
    });
  }

  async recallPreviousInputHistory(input: {
    projectID: ProjectId;
    skip?: number;
  }): Promise<InputHistoryEntry | null> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      return inputHistoryRepository.recallPreviousInputHistory(this.db, input);
    });
  }

  async searchInputHistory(input: {
    projectID: ProjectId;
    query: string;
    limit: number;
  }): Promise<InputHistoryEntry[]> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      return inputHistoryRepository.searchInputHistory(this.db, input);
    });
  }

  async getProjectPermission(projectID: ProjectId): Promise<PermissionRuleset | null> {
    return this.connectionAdmission.run(async () => {
      return localSettingsRepository.getProjectPermission(this.db, projectID);
    });
  }

  async saveProjectPermission(input: {
    projectID: ProjectId;
    permission: PermissionRuleset;
  }): Promise<PermissionRuleset> {
    return this.connectionAdmission.run(async () => {
      return localSettingsRepository.saveProjectPermission(this.db, input);
    });
  }

  getProjectPermissionMode(projectID: ProjectId): CollaborationMode | null {
    return this.connectionAdmission.run(() => {
      return localSettingsRepository.getProjectPermissionMode(this.db, projectID);
    });
  }

  saveProjectPermissionMode(input: {
    mode: CollaborationMode;
    projectID: ProjectId;
  }): CollaborationMode {
    return this.connectionAdmission.run(() => {
      return localSettingsRepository.saveProjectPermissionMode(this.db, input);
    });
  }

  async setRevert(input: {
    sessionID: SessionId;
    revert: SessionRevert;
    summary?: { additions: number; deletions: number; files: number; diffs?: FileDiff[] };
  }): Promise<void> {
    return this.connectionAdmission.run(async () => {
      return sessionRepository.setRevert(this.db, input);
    });
  }

  async clearRevert(sessionID: SessionId): Promise<void> {
    return this.connectionAdmission.run(async () => {
      return sessionRepository.clearRevert(this.db, sessionID);
    });
  }

}
