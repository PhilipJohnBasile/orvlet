import type {
  Logger,
  WorkspaceHookBundleSnapshot,
  WorkspaceHookReasonCode,
  WorkspaceHookScriptEntry,
  WorkspaceHookSecurityRevision,
} from "@orvlet/contracts";
import type { WorkspaceHookTrustCoordinator } from "./workspace-hook-trust-coordinator.js";
import {
  emitWorkspaceHookTelemetry,
  type WorkspaceHookTelemetryEvent,
  type WorkspaceHookTelemetryFields,
} from "./workspace-hook-telemetry.js";
import type { WorkspaceHookSnapshotEvaluation } from "./workspace-hook-trust-types.js";

export type WorkspaceHookActivationSource = "startup" | "resume" | "clear" | "compact";

export interface WorkspaceHookDispatchInput {
  /** Compatibility assertion for callers that hold a bundle target. Runtime registrations omit it. */
  bundleDigest?: string;
  hookDeclarationDigest: string;
  reviewItemId: string;
}

export type WorkspaceHookDispatchDecision =
  | { allowed: true }
  | {
      allowed: false;
      reasonCode: WorkspaceHookReasonCode;
      skipLifecycle?: boolean;
    };

// Soft gate disabled: the admission port reports the pending state after evaluation completes.
// pendingCount = the number of statements with configuredEnabled && admissionClass === "pending".
// pendingCount === 0 is also reported (an empty entry for the project).
export interface WorkspaceHookAdmissionState {
  pendingCount: number;
  bundleDigest: string;
  workspaceIdentity?: string;
}

export type WorkspaceHookAdmissionStateCallback = (state: WorkspaceHookAdmissionState) => void;

/** I/O port for reading direct entry script state; bootstrap injects `readWorkspaceHookScriptState`. */
export type WorkspaceHookScriptStateReader = (
  cwd: string,
  path: string,
  signal?: AbortSignal,
) => Promise<WorkspaceHookScriptEntry["state"]>;

export interface WorkspaceHookRuntimeAdmissionPort {
  activate(source: WorkspaceHookActivationSource, signal?: AbortSignal): Promise<void>;
  evaluateDispatch(input: WorkspaceHookDispatchInput): WorkspaceHookDispatchDecision;
  /** Re-verifies a direct entry script in the execution cwd after evaluateDispatch and before spawn. */
  verifyScriptEntry(input: {
    reviewItemId: string;
    cwd: string;
    signal?: AbortSignal;
  }): Promise<WorkspaceHookDispatchDecision>;
  getCurrentSnapshot(): WorkspaceHookBundleSnapshot;
  replaceSnapshot(snapshot: WorkspaceHookBundleSnapshot): void;
  invalidate(reasonCode: WorkspaceHookReasonCode): void;
}

export interface WorkspaceHookRuntimeAdmissionOptions {
  coordinator: WorkspaceHookTrustCoordinator;
  enabled?: boolean;
  logger?: Logger;
  ready: Promise<void>;
  /** Soft gate disabled: activate() completes the evaluation and reports the pending state. */
  onAdmissionStateChanged?: WorkspaceHookAdmissionStateCallback;
  /** When omitted, hooks with a recorded scriptEntry fail closed at verifyScriptEntry. */
  readScriptState?: WorkspaceHookScriptStateReader;
  snapshot: WorkspaceHookBundleSnapshot;
}

export class WorkspaceHookRuntimeAdmission implements WorkspaceHookRuntimeAdmissionPort {
  private readonly coordinator: WorkspaceHookTrustCoordinator;
  private readonly enabled: boolean;
  private readonly logger?: Logger;
  private readonly ready: Promise<void>;
  private readonly onAdmissionStateChanged?: WorkspaceHookAdmissionStateCallback;
  private readonly readScriptState?: WorkspaceHookScriptStateReader;
  private snapshot: WorkspaceHookBundleSnapshot;
  private readonly entriesByReviewItemId = new Map<string, string>();
  private evaluation?: WorkspaceHookSnapshotEvaluation;
  private validatedRevision?: WorkspaceHookSecurityRevision;
  private invalidatedReason?: WorkspaceHookReasonCode;
  private readonly emittedTelemetry = new Set<string>();
  private activated = false;
  private bootstrapFailed = false;

  constructor(options: WorkspaceHookRuntimeAdmissionOptions) {
    this.coordinator = options.coordinator;
    this.enabled = options.enabled ?? true;
    this.logger = options.logger;
    this.ready = options.ready;
    this.onAdmissionStateChanged = options.onAdmissionStateChanged;
    this.readScriptState = options.readScriptState;
    this.snapshot = options.snapshot;
    this.indexSnapshot(options.snapshot);
  }

  async activate(source: WorkspaceHookActivationSource, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!this.enabled) {
      if (!this.activated) {
        this.activated = true;
        this.emitTelemetryOnce("workspace_hook.feature_disabled", {
          workspaceIdentity: this.snapshot.workspaceIdentity,
          reasonCode: "workspace_hooks_feature_disabled",
          source,
        });
        // When the feature is disabled, pendingCount = 0, reporting the empty state.
        this.emitAdmissionState();
      }
      return;
    }
    if (!this.activated) {
      try {
        await waitForWorkspaceHookAdmission(this.ready, signal);
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        // A Trust store bootstrap failure must not expand the execution; main tasks and hooks from other sources can still continue.
        this.bootstrapFailed = true;
      }
      this.activated = true;
    }
    this.safeRefreshEvaluation();
    // Soft gate disabled: do not wait for review; report the pending state directly for projection/use.
    this.emitAdmissionState();
  }

  evaluateDispatch(input: WorkspaceHookDispatchInput): WorkspaceHookDispatchDecision {
    if (!this.matchesSnapshot(input)) {
      this.emitTelemetryOnce("workspace_hook.snapshot_mismatch", {
        workspaceIdentity: this.snapshot.workspaceIdentity,
        reasonCode: "workspace_hooks_snapshot_mismatch",
        bundleDigest: input.bundleDigest,
        declarationDigest: input.hookDeclarationDigest,
      });
      return {
        allowed: false,
        reasonCode: "workspace_hooks_snapshot_mismatch",
      };
    }
    if (this.invalidatedReason) {
      return { allowed: false, reasonCode: this.invalidatedReason };
    }
    if (!this.activated) {
      return { allowed: false, reasonCode: "workspace_hooks_pending_trust" };
    }
    if (!this.enabled) {
      return { allowed: false, reasonCode: "workspace_hooks_feature_disabled" };
    }
    if (this.bootstrapFailed) {
      this.emitTelemetryOnce("workspace_hook.trust_store_failure", {
        workspaceIdentity: this.snapshot.workspaceIdentity,
        reasonCode: "workspace_hooks_trust_store_corrupt",
      });
      return {
        allowed: false,
        reasonCode: "workspace_hooks_trust_store_corrupt",
      };
    }
    if (
      !this.validatedRevision ||
      !this.coordinator.validateSecurityRevision(
        this.snapshot.workspaceIdentity,
        this.validatedRevision,
      )
    ) {
      // It was only updated evaluation the leak admission state — external writing trust store
      // (as Settings pretrust) bump the revision afterward; banner pendingCount stays old until the next
      // The next activate must re-update it (pendingCount === 0 is also used to send, to use the empty point).
      this.refreshEvaluation();
      this.emitAdmissionState();
    }
    const item = this.evaluation?.items.find(
      (candidate) => candidate.reviewItemId === input.reviewItemId,
    );
    if (!item || item.hookDeclarationDigest !== input.hookDeclarationDigest) {
      this.emitTelemetryOnce("workspace_hook.snapshot_mismatch", {
        workspaceIdentity: this.snapshot.workspaceIdentity,
        bundleDigest: this.snapshot.bundleDigest,
        declarationDigest: input.hookDeclarationDigest,
        reasonCode: "workspace_hooks_snapshot_mismatch",
      });
      return {
        allowed: false,
        reasonCode: "workspace_hooks_snapshot_mismatch",
      };
    }
    if (item.effectiveRunnable) return { allowed: true };
    const reasonCode = item.reasonCode ?? "workspace_hooks_blocked_untrusted";
    if (reasonCode === "workspace_hooks_blocked_by_policy") {
      this.emitTelemetryOnce("workspace_hook.policy_blocked", {
        workspaceIdentity: this.snapshot.workspaceIdentity,
        bundleDigest: this.snapshot.bundleDigest,
        declarationDigest: item.hookDeclarationDigest,
        reasonCode,
      });
    }
    return {
      allowed: false,
      reasonCode,
      ...(!item.configuredEnabled ? { skipLifecycle: true } : {}),
    };
  }

  /**
   * Re-verifies the direct entry script in the execution cwd immediately before process dispatch.
   * Blocks dispatch if the script changed, disappeared, or cannot be verified, without mutating
   * the session snapshot (the next session computes a fresh digest).
   */
  async verifyScriptEntry(input: {
    reviewItemId: string;
    cwd: string;
    signal?: AbortSignal;
  }): Promise<WorkspaceHookDispatchDecision> {
    const entry = this.snapshot.hooks.find(
      (candidate) => candidate.reviewItemId === input.reviewItemId,
    );
    if (!entry) return { allowed: false, reasonCode: "workspace_hooks_snapshot_mismatch" };
    if (!await this.coordinator.verifyTrustSource(
      this.snapshot.workspaceIdentity, entry.hookDeclarationDigest, input.cwd, input.signal,
    )) return { allowed: false, reasonCode: "workspace_hooks_blocked_untrusted" };
    const recorded = entry.scriptEntry;
    if (!recorded) return { allowed: true };
    if (recorded.state.kind !== "file" || !this.readScriptState) {
      return { allowed: false, reasonCode: "workspace_hook_script_unavailable" };
    }
    const current = await this.readScriptState(input.cwd, recorded.path, input.signal);
    if (current.kind === "file" && current.sha256 === recorded.state.sha256) {
      return { allowed: true };
    }
    const reasonCode: WorkspaceHookReasonCode =
      current.kind === "file"
        ? "workspace_hook_declaration_changed"
        : "workspace_hook_script_unavailable";
    this.logger?.warn("Workspace Hook script verification blocked dispatch", {
      event: "workspace_hook.script_verification_blocked",
      module: "core.hooks",
      reasonCode,
      currentState: current.kind,
    });
    return { allowed: false, reasonCode };
  }

  getCurrentSnapshot(): WorkspaceHookBundleSnapshot {
    return this.snapshot;
  }

  replaceSnapshot(snapshot: WorkspaceHookBundleSnapshot): void {
    if (snapshot.workspaceIdentity !== this.snapshot.workspaceIdentity) {
      // No change: the caller can only replace the current photo identity using the same workspaceIdentity
      // Replacement means the caller confused the workspace boundary — this is a programming error rather than a runtime timing condition, so it is missing
      // Not a silent no-op or a soft result (fail-loud). The caller must:
      //   1. Complete your own write submission before calling (B); the runtime does not write back to the outside);
      //   2. using try/catch the package is called — the unusual thing that is thrown is not to be burned turn the level.
      // The only current calling party: workspace-hook-review-controller.ts of toggle the path,
      // The writeCommitted The logic has met the above conditions. Adding new callers must deal with this abnormality separately at the call point.
      throw new Error("Cannot replace a Workspace Hook snapshot across workspace identities");
    }
    this.snapshot = snapshot;
    this.entriesByReviewItemId.clear();
    this.indexSnapshot(snapshot);
    this.evaluation = undefined;
    this.validatedRevision = undefined;
    this.invalidatedReason = undefined;
    if (this.activated) {
      this.refreshEvaluation();
      this.emitAdmissionState();
    }
  }

  invalidate(reasonCode: WorkspaceHookReasonCode): void {
    this.invalidatedReason = reasonCode;
    this.evaluation = undefined;
    this.validatedRevision = undefined;
  }

  private indexSnapshot(snapshot: WorkspaceHookBundleSnapshot): void {
    for (const entry of snapshot.hooks) {
      this.entriesByReviewItemId.set(entry.reviewItemId, entry.hookDeclarationDigest);
    }
  }

  private matchesSnapshot(input: WorkspaceHookDispatchInput): boolean {
    return (
      (input.bundleDigest === undefined || input.bundleDigest === this.snapshot.bundleDigest) &&
      this.entriesByReviewItemId.get(input.reviewItemId) === input.hookDeclarationDigest
    );
  }

  // The soft door prohibited:Reported pending The state. pendingCount = configuredEnabled && admissionClass === "pending".
  private emitAdmissionState(): void {
    if (!this.onAdmissionStateChanged) return;
    const evaluation = this.evaluation;
    const pendingCount = evaluation
      ? evaluation.items.filter(
          (item) => item.configuredEnabled && item.admissionClass === "pending",
        ).length
      : 0;
    this.onAdmissionStateChanged({
      pendingCount,
      bundleDigest: this.snapshot.bundleDigest,
      ...(this.snapshot.workspaceIdentity
        ? { workspaceIdentity: this.snapshot.workspaceIdentity }
        : {}),
    });
  }

  private emitTelemetryOnce(
    event: WorkspaceHookTelemetryEvent,
    fields: WorkspaceHookTelemetryFields,
  ): void {
    const key = [
      event,
      fields.reasonCode,
      fields.bundleDigest,
      fields.declarationDigest,
      fields.source,
    ].join(":");
    if (this.emittedTelemetry.has(key)) return;
    this.emittedTelemetry.add(key);
    emitWorkspaceHookTelemetry(this.logger, event, fields);
  }

  private refreshEvaluation(): void {
    if (!this.enabled || this.bootstrapFailed || this.invalidatedReason) return;
    const evaluation = this.coordinator.evaluateSnapshot({ snapshot: this.snapshot });
    this.evaluation = evaluation;
    this.validatedRevision = { ...evaluation.securityRevision };
  }

  /**
   * refreshEvaluation Called coordinator.evaluateSnapshot,
   * The latter is in a permanent state of deformity ( zod parse It will be wrong. the abnormality cannot go out directly activate →
   * runSessionStartHooks → The whole turn, Causes the user/Additional Hook It fails, and every trial
   * (The document itself says"Main tasks and other sources Hook can continue").
   *
   * comparison evaluateDispatch The route has passed resolveHookRunAdmission of try/catch The bottom,
   * activate the route must also have the same bottom: capture behind bootstrapFailed=true — fail-closed,
   * evaluateDispatch The sign is back workspace_hooks_trust_store_corrupt refusing to execute,
   * refreshEvaluation The short road is not again tested by the sign itself. turn Continue to move, not workspace Hook not affected.
   */
  private safeRefreshEvaluation(): void {
    if (!this.enabled || this.bootstrapFailed || this.invalidatedReason) return;
    try {
      this.refreshEvaluation();
    } catch {
      this.bootstrapFailed = true;
      this.evaluation = undefined;
      this.validatedRevision = undefined;
    }
  }
}

function waitForWorkspaceHookAdmission<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(signal.reason ?? new Error("Workspace Hook admission aborted"));
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

export function createWorkspaceHookRuntimeAdmission(
  options: WorkspaceHookRuntimeAdmissionOptions,
): WorkspaceHookRuntimeAdmission {
  return new WorkspaceHookRuntimeAdmission(options);
}
