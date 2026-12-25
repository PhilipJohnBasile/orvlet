import type {
  WorkspaceHookBundleSnapshot,
  WorkspaceHookPolicy,
  WorkspaceHookReasonCode,
  WorkspaceHookSecurityRevision,
  WorkspaceHookTrustRecord,
} from "@orvlet/contracts";
import {
  workspaceHookPolicySchema,
  workspaceHookTrustRecordSchema,
} from "@orvlet/contracts";
import { evaluateWorkspaceHookEntry, trustKey } from "./workspace-hook-trust-evaluation.js";
import {
  InMemoryWorkspaceHookPolicyProvider,
  type WorkspaceHookPolicyProvider,
} from "./workspace-hook-policy.js";
import type {
  WorkspaceHookSnapshotEvaluation,
  WorkspaceHookTrustStoreState,
} from "./workspace-hook-trust-types.js";

export interface WorkspaceHookTrustCoordinatorOptions {
  coordinatorEpoch: string;
  policyProvider?: WorkspaceHookPolicyProvider;
  verifyDirectGrant?: (workspace: string, digest: string, signal?: AbortSignal) => Promise<boolean>;
  /** Read-only. Policy decisions, reviews and grant writes keep the checkout's own identity. */
  inheritance?: {
    workspaceIdentity: string;
    sourceIdentity: string;
    verify: (cwd: string, digest: string, signal?: AbortSignal) => Promise<boolean>;
  };
}

export class WorkspaceHookTrustCoordinator {
  private readonly coordinatorEpoch: string;
  private readonly policyProvider: WorkspaceHookPolicyProvider;
  private readonly verifyDirectGrant: WorkspaceHookTrustCoordinatorOptions["verifyDirectGrant"];
  private readonly inheritance: WorkspaceHookTrustCoordinatorOptions["inheritance"];
  private readonly revisions = new Map<string, number>();
  private readonly persistentRecords = new Map<string, WorkspaceHookTrustRecord>();
  private readonly revokedKeys = new Set<string>();
  private storeState: WorkspaceHookTrustStoreState = { status: "missing" };

  constructor(options: WorkspaceHookTrustCoordinatorOptions) {
    if (!options.coordinatorEpoch.trim()) throw new Error("coordinatorEpoch must not be empty");
    this.coordinatorEpoch = options.coordinatorEpoch;
    this.inheritance = options.inheritance;
    this.verifyDirectGrant = options.verifyDirectGrant;
    this.policyProvider = options.policyProvider ?? new InMemoryWorkspaceHookPolicyProvider();
    this.policyProvider.subscribe((change) => {
      if (change.workspaceIdentity) {
        this.bumpRevision(change.workspaceIdentity);
        return;
      }
      for (const workspaceIdentity of this.listKnownWorkspaceIdentities()) {
        this.bumpRevision(workspaceIdentity);
      }
    });
  }

  getPolicy(workspaceIdentity: string): WorkspaceHookPolicy {
    return this.resolvePolicy(workspaceIdentity).policy;
  }

  assertPersistentTrustMutationAllowed(workspaceIdentity: string): void {
    const policy = this.resolvePolicy(workspaceIdentity).policy;
    if (policy.mode !== "user_decides") {
      throw new Error(`Policy ${policy.mode} does not allow persistent Trust mutation`);
    }
  }

  /**
   * Non-fake version qualification is determined: controller of respond in mutation Use it back to accuracy reasonCode
   * (Strategy cannot be rejected catch-all The wrong report trust_store_corrupt);
   * applyDecision within assert The edition is retained as the second depth.
   */
  canMutatePersistentTrust(workspaceIdentity: string): boolean {
    return this.resolvePolicy(workspaceIdentity).policy.mode === "user_decides";
  }

  replacePersistentTrustRecords(
    records: readonly WorkspaceHookTrustRecord[],
    state: WorkspaceHookTrustStoreState,
  ): void {
    const previousWorkspaces = new Set(
      Array.from(this.persistentRecords.values(), (record) => record.workspaceIdentity),
    );
    this.persistentRecords.clear();
    for (const value of records) {
      const record = workspaceHookTrustRecordSchema.parse(value);
      this.persistentRecords.set(
        trustKey(record.workspaceIdentity, record.hookDeclarationDigest),
        record,
      );
      this.revokedKeys.delete(trustKey(record.workspaceIdentity, record.hookDeclarationDigest));
      previousWorkspaces.add(record.workspaceIdentity);
    }
    this.storeState = { ...state };
    if (state.status === "corrupt") {
      for (const workspaceIdentity of this.listKnownWorkspaceIdentities()) {
        previousWorkspaces.add(workspaceIdentity);
      }
    }
    for (const workspaceIdentity of previousWorkspaces) this.bumpRevision(workspaceIdentity);
  }

  revoke(input: {
    workspaceIdentity: string;
    hookDeclarationDigests: readonly string[];
  }): WorkspaceHookSecurityRevision {
    const digests = unique(input.hookDeclarationDigests);
    for (const digest of digests) {
      const key = trustKey(input.workspaceIdentity, digest);
      this.persistentRecords.delete(key);
      this.revokedKeys.add(key);
    }
    return this.bumpRevision(input.workspaceIdentity);
  }

  private canInherit(workspace: string, digest: string): boolean {
    const link = this.inheritance;
    if (!link || link.workspaceIdentity !== workspace || this.revokedKeys.has(trustKey(workspace, digest))) return false;
    return this.persistentRecords.has(trustKey(link.sourceIdentity, digest))
      && this.resolvePolicy(link.sourceIdentity).policy.mode !== "deny";
  }

  async verifyTrustSource(workspace: string, digest: string, cwd: string, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    const link = this.inheritance;
    const borrowed = link?.workspaceIdentity === workspace
      && !this.persistentRecords.has(trustKey(workspace, digest));
    try {
      if (borrowed && (!this.canInherit(workspace, digest) || !await link.verify(cwd, digest, signal))) {
        return false;
      }
      if (!borrowed && this.verifyDirectGrant && !await this.verifyDirectGrant(workspace, digest, signal)) {
        return false;
      }
      await this.policyProvider.refresh?.();
      if (signal?.aborted || this.resolvePolicy(workspace).policy.mode === "deny") return false;
      if (borrowed) return this.canInherit(workspace, digest);
      const key = trustKey(workspace, digest);
      return !this.revokedKeys.has(key) && (!this.verifyDirectGrant || this.persistentRecords.has(key));
    } catch {
      return false;
    }
  }

  evaluateSnapshot(input: { snapshot: WorkspaceHookBundleSnapshot }): WorkspaceHookSnapshotEvaluation {
    const workspaceIdentity = input.snapshot.workspaceIdentity;
    this.ensureRevision(workspaceIdentity);
    const policyResult = this.resolvePolicy(workspaceIdentity);
    const items = input.snapshot.hooks.map((entry) =>
      evaluateWorkspaceHookEntry({
        entry,
        snapshot: input.snapshot,
        policy: policyResult.policy,
        persistentRecords: this.persistentRecords,
        inherited: this.canInherit(workspaceIdentity, entry.hookDeclarationDigest),
        revokedKeys: this.revokedKeys,
        storeStatus: this.storeState.status,
      }),
    );
    return {
      workspaceIdentity,
      bundleDigest: input.snapshot.bundleDigest,
      policy: policyResult.policy,
      securityRevision: this.getSecurityRevision(workspaceIdentity),
      storeStatus: this.storeState.status,
      ...(policyResult.reasonCode
        ? { reasonCode: policyResult.reasonCode }
        : this.storeState.status === "corrupt"
          ? { reasonCode: "workspace_hooks_trust_store_corrupt" as const }
          : {}),
      items,
    };
  }

  getSecurityRevision(workspaceIdentity: string): WorkspaceHookSecurityRevision {
    return {
      coordinatorEpoch: this.coordinatorEpoch,
      counter: this.ensureRevision(workspaceIdentity),
    };
  }

  validateSecurityRevision(
    workspaceIdentity: string,
    revision: WorkspaceHookSecurityRevision,
  ): boolean {
    return (
      revision.coordinatorEpoch === this.coordinatorEpoch &&
      revision.counter === this.ensureRevision(workspaceIdentity)
    );
  }

  private resolvePolicy(workspaceIdentity: string): {
    policy: WorkspaceHookPolicy;
    reasonCode?: WorkspaceHookReasonCode;
  } {
    try {
      return {
        policy: workspaceHookPolicySchema.parse(this.policyProvider.getPolicy(workspaceIdentity)),
      };
    } catch {
      return {
        policy: {
          mode: "deny",
          reason: "Workspace Hook policy provider unavailable",
          policyRevision: "provider-error:fail-closed",
        },
        reasonCode: "workspace_hooks_blocked_by_policy",
      };
    }
  }

  private bumpRevision(workspaceIdentity: string): WorkspaceHookSecurityRevision {
    const counter = this.ensureRevision(workspaceIdentity) + 1;
    this.revisions.set(workspaceIdentity, counter);
    if (this.inheritance?.sourceIdentity === workspaceIdentity) {
      const checkout = this.inheritance.workspaceIdentity;
      this.revisions.set(checkout, this.ensureRevision(checkout) + 1);
    }
    return { coordinatorEpoch: this.coordinatorEpoch, counter };
  }

  private ensureRevision(workspaceIdentity: string): number {
    const current = this.revisions.get(workspaceIdentity);
    if (current !== undefined) return current;
    this.revisions.set(workspaceIdentity, 0);
    return 0;
  }

  private listKnownWorkspaceIdentities(): Set<string> {
    const result = new Set(this.revisions.keys());
    for (const record of this.persistentRecords.values()) result.add(record.workspaceIdentity);
    return result;
  }
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}
