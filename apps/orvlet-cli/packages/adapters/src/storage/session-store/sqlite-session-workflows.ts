import type { CreateScriptWorkflowActivityInput, CreateScriptWorkflowRunInput, CreateSessionTaskLinkInput, ScriptWorkflowActivityRecord, ScriptWorkflowDefinitionRecord, ScriptWorkflowEventRecord, ScriptWorkflowRunRecord, ScriptWorkflowRunStatus, SessionId, SessionTaskLinkRecord, UpsertScriptWorkflowDefinitionInput, UpdateScriptWorkflowActivityInput, UpdateScriptWorkflowRunInput } from "@orvlet/contracts";
import type { JournalStorePort } from "@orvlet/dynamic-workflow";
import type { SessionStoreDebugCounts } from "./options.js";
import { createDwfJournalStore } from "./repositories/dwf-journal.js";
import * as debugRepository from "./repositories/debug.js";
import * as scriptWorkflowActivityRepository from "./repositories/script-workflow-activities.js";
import * as scriptWorkflowRunRepository from "./repositories/script-workflow-runs.js";
import { SqliteSessionPreferences } from "./sqlite-session-preferences.js";

export abstract class SqliteSessionWorkflows extends SqliteSessionPreferences {
  private dwfJournalStore?: JournalStorePort;

  async upsertScriptWorkflowDefinition(
    input: UpsertScriptWorkflowDefinitionInput,
  ): Promise<ScriptWorkflowDefinitionRecord> {
    return this.connectionAdmission.run(async () => {
      return scriptWorkflowRunRepository.upsertScriptWorkflowDefinition(this.db, input);
    });
  }

  async createScriptWorkflowRun(
    input: CreateScriptWorkflowRunInput,
  ): Promise<ScriptWorkflowRunRecord> {
    return this.connectionAdmission.run(async () => {
      return scriptWorkflowRunRepository.createScriptWorkflowRun(this.db, input);
    });
  }

  async updateScriptWorkflowRun(
    input: UpdateScriptWorkflowRunInput,
  ): Promise<ScriptWorkflowRunRecord> {
    return this.connectionAdmission.run(async () => {
      return scriptWorkflowRunRepository.updateScriptWorkflowRun(this.db, input);
    });
  }

  async getScriptWorkflowRun(runId: string): Promise<ScriptWorkflowRunRecord | null> {
    return this.connectionAdmission.run(async () => {
      return scriptWorkflowRunRepository.getScriptWorkflowRun(this.db, runId);
    });
  }

  async listScriptWorkflowRuns(input?: {
    cwd?: string;
    limit?: number;
    statuses?: readonly ScriptWorkflowRunStatus[];
  }): Promise<ScriptWorkflowRunRecord[]> {
    return this.connectionAdmission.run(async () => {
      return scriptWorkflowRunRepository.listScriptWorkflowRuns(this.db, input);
    });
  }

  async createScriptWorkflowActivity(
    input: CreateScriptWorkflowActivityInput,
  ): Promise<ScriptWorkflowActivityRecord> {
    return this.connectionAdmission.run(async () => {
      return scriptWorkflowActivityRepository.createScriptWorkflowActivity(this.db, input);
    });
  }

  async updateScriptWorkflowActivity(
    input: UpdateScriptWorkflowActivityInput,
  ): Promise<ScriptWorkflowActivityRecord> {
    return this.connectionAdmission.run(async () => {
      return scriptWorkflowActivityRepository.updateScriptWorkflowActivity(this.db, input);
    });
  }

  async findCachedScriptWorkflowActivity(input: {
    callPath: string;
    inputHash: string;
    runId: string;
  }): Promise<ScriptWorkflowActivityRecord | null> {
    return this.connectionAdmission.run(async () => {
      return scriptWorkflowActivityRepository.findCachedScriptWorkflowActivity(this.db, input);
    });
  }

  async listScriptWorkflowActivities(input: {
    runId: string;
  }): Promise<ScriptWorkflowActivityRecord[]> {
    return this.connectionAdmission.run(async () => {
      return scriptWorkflowActivityRepository.listScriptWorkflowActivities(this.db, input);
    });
  }

  async appendScriptWorkflowEvent(input: {
    activityId?: string;
    id: string;
    payload?: unknown;
    phase?: string;
    runId: string;
    type: string;
  }): Promise<ScriptWorkflowEventRecord> {
    return this.connectionAdmission.run(async () => {
      return scriptWorkflowActivityRepository.appendScriptWorkflowEvent(this.db, input);
    });
  }

  async listScriptWorkflowEvents(input: {
    limit?: number;
    runId: string;
  }): Promise<ScriptWorkflowEventRecord[]> {
    return this.connectionAdmission.run(async () => {
      return scriptWorkflowActivityRepository.listScriptWorkflowEvents(this.db, input);
    });
  }

  async createSessionTaskLink(input: CreateSessionTaskLinkInput): Promise<SessionTaskLinkRecord> {
    return this.connectionAdmission.run(async () => {
      return scriptWorkflowActivityRepository.createSessionTaskLink(this.db, input);
    });
  }

  /**
   * dynamic-workflow Execute the engine durable journal (dwf_* The port is synchronized, so here is back
   * The port object itself, not the method by method — the engine holds it, read it at its own pace.
   */
  workflowJournalStore(): JournalStorePort {
    return this.connectionAdmission.run(() => {
      this.dwfJournalStore ??= this.connectionAdmission.guardPort(createDwfJournalStore(this.db));
      return this.dwfJournalStore;
    });
  }

  debugMigrationIds(): string[] {
    return this.connectionAdmission.run(() => {
      return debugRepository.debugMigrationIds(this.db);
    });
  }

  debugCounts(sessionID?: SessionId): SessionStoreDebugCounts {
    return this.connectionAdmission.run(() => {
      return debugRepository.debugCounts(this.db, sessionID);
    });
  }
}
