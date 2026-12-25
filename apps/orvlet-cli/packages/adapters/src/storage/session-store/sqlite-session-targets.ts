import { createPublicKey } from "node:crypto";
import type { AuditAppendResult, AuditEntry, AuditEntryInput, AuditLogQuery, AuditSigningInfo, AuditVerifyOptions, AuditVerifyResult, GoalStatus, AppUsageQueryInput, AppUsageQueryResult, ModelUsageRecord, SessionGoal, SessionId, TaskUsageQueryInput, TaskUsageQueryResult, ToolUsageRecord, TurnUsageRecord, UsageAttributionRecord } from "@orvlet/contracts";
import { accountSessionTargetUsage, clearSessionTarget, cloneSessionTargetForFork, createSessionTarget, finishSessionTargetRun, heartbeatSessionTargetRun, readSessionTarget, recoverInterruptedSessionTargetRun, setSessionTarget, startSessionTargetRun, updateSessionTargetSummaryTitle, updateSessionTargetStatus } from "../session-target.js";
import * as usageRepository from "./repositories/usage.js";
import * as auditLogRepository from "./repositories/audit-log.js";
import { SqliteSessionMessages } from "./sqlite-session-messages.js";

const AUDIT_SIGNED_APPEND_ATTEMPTS = 8;

export abstract class SqliteSessionTargets extends SqliteSessionMessages {
  async readTarget(input: { sessionID: SessionId }): Promise<SessionGoal | null> {
    return this.connectionAdmission.run(async () => {
      return readSessionTarget(this.db, input);
    });
  }

  async setTarget(input: {
    objective: string;
    sessionID: SessionId;
    status?: GoalStatus;
    tokenBudget?: number | null;
    costBudgetUsd?: number | null;
  }): Promise<SessionGoal> {
    return this.connectionAdmission.run(async () => {
      return setSessionTarget(this.db, {
        objective: input.objective,
        sessionID: input.sessionID,
        status: input.status ?? "active",
        tokenBudget: input.tokenBudget,
        costBudgetUsd: input.costBudgetUsd,
      });
    });
  }

  async cloneTargetForFork(input: {
    source: SessionGoal;
    sessionID: SessionId;
    status?: GoalStatus;
  }): Promise<SessionGoal> {
    return this.connectionAdmission.run(async () => {
      this.throwBeforeWrite();
      return cloneSessionTargetForFork(this.db, {
        source: input.source,
        sessionID: input.sessionID,
        status: input.status ?? input.source.status,
      });
    });
  }

  async createTarget(input: {
    objective: string;
    sessionID: SessionId;
    tokenBudget?: number | null;
  }): Promise<SessionGoal | null> {
    return this.connectionAdmission.run(async () => {
      return createSessionTarget(this.db, input);
    });
  }

  async updateTargetStatus(input: {
    sessionID: SessionId;
    status: GoalStatus;
  }): Promise<SessionGoal | null> {
    return this.connectionAdmission.run(async () => {
      return updateSessionTargetStatus(this.db, input);
    });
  }

  async startTargetRun(input: {
    sessionID: SessionId;
    targetID: string;
    inputID: string;
    startedAtMs: number;
  }): Promise<SessionGoal | null> {
    return this.connectionAdmission.run(async () => {
      return startSessionTargetRun(this.db, input);
    });
  }

  async heartbeatTargetRun(input: {
    sessionID: SessionId;
    targetID: string;
    inputID: string;
    seenAtMs: number;
  }): Promise<SessionGoal | null> {
    return this.connectionAdmission.run(async () => {
      return heartbeatSessionTargetRun(this.db, input);
    });
  }

  async finishTargetRun(input: {
    sessionID: SessionId;
    targetID: string;
    inputID: string;
    endedAtMs: number;
    status?: GoalStatus;
    tokensUsedDelta?: number;
  }): Promise<SessionGoal | null> {
    return this.connectionAdmission.run(async () => {
      return finishSessionTargetRun(this.db, input);
    });
  }

  async recoverInterruptedTargetRun(input: { sessionID: SessionId }): Promise<SessionGoal | null> {
    return this.connectionAdmission.run(async () => {
      return recoverInterruptedSessionTargetRun(this.db, input);
    });
  }

  async accountTargetUsage(input: {
    sessionID: SessionId;
    targetID: string;
    tokensUsedDelta?: number;
    timeUsedSecondsDelta?: number;
  }): Promise<SessionGoal | null> {
    return this.connectionAdmission.run(async () => {
      return accountSessionTargetUsage(this.db, input);
    });
  }

  async updateTargetSummaryTitle(input: {
    sessionID: SessionId;
    targetID: string;
    summaryTitle: string;
  }): Promise<SessionGoal | null> {
    return this.connectionAdmission.run(async () => {
      return updateSessionTargetSummaryTitle(this.db, input);
    });
  }

  async clearTarget(input: { sessionID: SessionId }): Promise<boolean> {
    return this.connectionAdmission.run(async () => {
      return clearSessionTarget(this.db, input);
    });
  }

  async recordModelUsage(input: ModelUsageRecord): Promise<void> {
    return this.connectionAdmission.run(async () => {
      return usageRepository.recordModelUsage(this.db, input);
    });
  }

  async upsertTurnUsage(input: TurnUsageRecord): Promise<void> {
    return this.connectionAdmission.run(async () => {
      return usageRepository.upsertTurnUsage(this.db, input);
    });
  }

  async upsertToolUsage(input: ToolUsageRecord): Promise<void> {
    return this.connectionAdmission.run(async () => {
      return usageRepository.upsertToolUsage(this.db, input);
    });
  }

  async recordUsageAttribution(input: UsageAttributionRecord): Promise<void> {
    return this.connectionAdmission.run(async () => {
      return usageRepository.recordUsageAttribution(this.db, input);
    });
  }

  async appendAuditEntry(input: AuditEntryInput): Promise<void | AuditAppendResult> {
    const signer = await auditLogRepository.currentAuditSigner();
    if (signer?.kind !== "remote") {
      return this.connectionAdmission.run(async () => {
        this.throwBeforeWrite();
        const local = signer ? { keyId: signer.keyId, privateKey: signer.privateKey } : undefined;
        auditLogRepository.notifyAuditHead(auditLogRepository.appendAuditEntry(this.db, input, local));
      });
    }
    // The Host signs with its Secure Enclave key (specs/audit-log-secure-enclave-v153.md). The write
    // lock is never held while waiting: hash against the head, sign, then insert only if the head
    // is unchanged; another process's append in between means starting over.
    for (let attempt = 0; attempt < AUDIT_SIGNED_APPEND_ATTEMPTS; attempt += 1) {
      const prepared = await this.connectionAdmission.run(async () =>
        auditLogRepository.prepareAuditEntry(this.db, input, signer.keyId),
      );
      let signature: Uint8Array;
      try {
        signature = await signer.sign(Buffer.from(prepared.hash, "hex"));
        const publicKey = createPublicKey({ key: Buffer.from(signer.publicKeyDer), format: "der", type: "spki" });
        if (!auditLogRepository.verifyAuditEntrySignature(publicKey, prepared.hash, Buffer.from(signature).toString("base64"))) {
          throw new Error("The Host's audit signature does not match its Secure Enclave key.");
        }
      } catch (error) {
        // Never fall back to another key: keep the record, chained but unsigned, and say why.
        const reason = (error instanceof Error ? error.message : String(error)).slice(0, 500);
        auditLogRepository.recordAuditSignResult(reason);
        await this.connectionAdmission.run(async () => {
          this.throwBeforeWrite();
          auditLogRepository.appendAuditEntry(this.db, input, undefined);
        });
        return { unsignedReason: reason };
      }
      const head = await this.connectionAdmission.run(async () => {
        this.throwBeforeWrite();
        return auditLogRepository.commitPreparedAuditEntry(this.db, prepared, signature);
      });
      if (head) {
        auditLogRepository.recordAuditSignResult(undefined);
        auditLogRepository.notifyAuditHead(head);
        return;
      }
    }
    // Never drop the entry: store it chained but unsigned, so strict verification shows the gap.
    const reason = `The audit log kept changing while this entry was being signed (${AUDIT_SIGNED_APPEND_ATTEMPTS} attempts), so it was stored unsigned.`;
    auditLogRepository.recordAuditSignResult(reason);
    await this.connectionAdmission.run(async () => {
      this.throwBeforeWrite();
      auditLogRepository.appendAuditEntry(this.db, input, undefined);
    });
    return { unsignedReason: reason };
  }

  async listAuditEntries(query?: AuditLogQuery): Promise<AuditEntry[]> {
    return this.connectionAdmission.run(async () => {
      return auditLogRepository.listAuditEntries(this.db, query);
    });
  }

  async verifyAuditLog(publicKeys: Record<string, Uint8Array>, options?: AuditVerifyOptions): Promise<AuditVerifyResult> {
    return this.connectionAdmission.run(async () => {
      return auditLogRepository.verifyAuditLog(this.db, publicKeys, options);
    });
  }

  /** Every key this machine signed with (retired keys and the active one), for verification (SPKI DER). */
  async auditPublicKeys(): Promise<Record<string, Uint8Array>> {
    const info = await auditLogRepository.auditSigningInfo();
    const keys: Record<string, Uint8Array> = {};
    for (const key of [...info.retiredKeys, ...(info.key ? [info.key] : [])]) keys[key.keyId] = key.publicKeyDer;
    return keys;
  }

  /** How new entries are signed on this machine: backend, active and retired keys, notice. */
  async auditSigningInfo(): Promise<AuditSigningInfo> {
    return auditLogRepository.auditSigningInfo();
  }

  async pruneUsage(input?: { beforeTime?: number }): Promise<void> {
    return this.connectionAdmission.run(async () => {
      return usageRepository.pruneUsage(this.db, input);
    });
  }

  async queryAppUsage(input: AppUsageQueryInput): Promise<AppUsageQueryResult> {
    return this.connectionAdmission.run(async () => {
      return usageRepository.queryAppUsage(this.db, input);
    });
  }

  async queryTaskUsage(input: TaskUsageQueryInput): Promise<TaskUsageQueryResult> {
    return this.connectionAdmission.run(async () => {
      return usageRepository.queryTaskUsage(this.db, input);
    });
  }

  async queryModelUsageSince(input: { sessionID: SessionId; since: number; querySource?: string }): Promise<{ totalTokens: number; costUsd: number | null; unknownRequests: number; unknownCostRequests: number; historyComplete: boolean }> {
    return this.connectionAdmission.run(async () => {
      return usageRepository.queryModelUsageSince(this.db, input);
    });
  }

  async querySessionCostSince(input: { sessionID: SessionId; since: number }): Promise<number | null> {
    return this.connectionAdmission.run(async () => {
      return usageRepository.querySessionCostSince(this.db, input);
    });
  }

  async queryDescendantUsageSince(input: {
    sessionID: SessionId;
    since: number;
  }): Promise<{ totalTokens: number; costUsd: number | null }> {
    return this.connectionAdmission.run(async () => {
      return usageRepository.queryDescendantUsageSince(this.db, input);
    });
  }

}
