import {
  SessionEventType,
  type WorkspaceHookBundleSnapshot,
  type WorkspaceHookReasonCode,
} from "@orvlet/contracts";
import type {
  WorkspaceHookReviewFlow,
  WorkspaceHookReviewFlowRegistry,
  WorkspaceHookRuntimeAdmissionPort,
  WorkspaceHookTrustCoordinator,
  WorkspaceHookReviewTarget,
} from "@orvlet/core";
import type {
  WorkspaceHookReviewDecision,
  WorkspaceHookReviewRequestPayload,
} from "@orvlet/shared/orvlet-protocol-v4";
import { WorkspaceHookMutationError } from "@orvlet/shared/workspace-hook-mutation";
import type {
  WorkspaceHookReviewCommandResult,
  WorkspaceHookReviewHostPort,
  WorkspaceHookReviewMutationPort,
} from "./workspace-hook-review-types.js";
import type { WorkspaceHookReviewTelemetry } from "./workspace-hook-review-telemetry.js";

export abstract class WorkspaceHookReviewMutationMethods {
  protected abstract readonly admission: WorkspaceHookRuntimeAdmissionPort;
  protected abstract readonly coordinator: WorkspaceHookTrustCoordinator;
  protected abstract readonly host: WorkspaceHookReviewHostPort;
  protected abstract readonly telemetry: WorkspaceHookReviewTelemetry;
  protected abstract readonly mutation: WorkspaceHookReviewMutationPort;
  protected abstract readonly sessionId: string;
  protected abstract readonly registry: WorkspaceHookReviewFlowRegistry;
  protected abstract enqueueMutation<T>(operation: () => Promise<T>): Promise<T>;
  protected abstract applyPersistentTrust(
    reviewItemIds: readonly string[],
  ): Promise<{ grantedRecordCount?: number }>;
  protected abstract refreshPendingFlow(
    snapshot: WorkspaceHookBundleSnapshot,
  ): Promise<WorkspaceHookReviewFlow | undefined>;
  protected abstract emitAdmissionUpdatedAfterMutation(): Promise<void>;

  respond(
    target: WorkspaceHookReviewTarget,
    decision: WorkspaceHookReviewDecision,
  ): Promise<WorkspaceHookReviewCommandResult> {
    return this.enqueueMutation(async () => {
      const validation = this.registry.validate(target, decision);
      if (!validation.accepted) {
        this.telemetry.responseRejected(target, validation.reasonCode);
        return validation;
      }
      const flow = this.registry.getCurrentFlow(this.sessionId);
      if (!flow) {
        return {
          accepted: false,
          reasonCode: "workspace_hooks_review_superseded" as const,
        };
      }
      const snapshot = this.admission.getCurrentSnapshot();
      // Currently, the request is bound to an immutable snapshot bundle when it is opened.
      // replaceSnapshot only switches a valid entity (via refreshPendingFlow superseding the previous
      // flow); the equivalence test relies on this staying hidden and unchanged; once the config hot-watch watcher becomes the second
      // call and surrounding refreshPendingFlow, the missing tombstone authorization brings a new bundle to the top.
      // and a clear test compatible with revokeCurrent, eliminating hidden dependencies.
      if (
        target.workspaceIdentity !== snapshot.workspaceIdentity ||
        target.bundleDigest !== snapshot.bundleDigest
      ) {
        this.telemetry.responseRejected(
          target,
          "workspace_hooks_snapshot_mismatch",
        );
        return {
          accepted: false,
          reasonCode: "workspace_hooks_snapshot_mismatch" as const,
        };
      }
      // grant pre-checks the policy qualification of persistent Trust: applyDecision inside
      // assertPersistentTrustMutationAllowed throwing policy refuses to fall through to catch-all,
      // All will report trust_store_corrupt ("Trust storage damage") when the business policy is strict
      // The user sees the error diagnosis; and revoke Route matching: front check + accurately reasonCode.
      if (
        !this.coordinator.canMutatePersistentTrust(snapshot.workspaceIdentity)
      ) {
        this.telemetry.responseRejected(
          target,
          "workspace_hooks_blocked_by_policy",
        );
        return {
          accepted: false,
          reasonCode: "workspace_hooks_blocked_by_policy" as const,
        };
      }
      let applied: { grantedRecordCount?: number };
      try {
        applied = await this.applyPersistentTrust(validation.reviewItemIds);
      } catch (error) {
        // applyDecision it can be mistaken for non-save reasons —
        // resolveWorkspaceHookReviewDigests
        // to the unknown reviewItemId, coordinator internal errors, store Failure to go naked catch They will take all
        // Failure is reported trust_store_corrupt and completely remove the original mistakes, and toggle the same path.
        // reasonCode No change (new need) contracts review), only treating
        // errorMessage to enter telemetry to return.
        //
        // The De-allergy : WorkspaceHookMutationError of message It is up to allergy
        // (see workspace-hook-review-mutation.ts Use of workspaceIdentitySummary / digestSummary).
        // by arbitrary Error only take error.message — upward error point
        // must ensure that the message does not contain absolute route/complete digest
        // (Prohibited reporting workspace path / source path).
        this.telemetry.trustStoreFailure(
          target.bundleDigest,
          error instanceof Error ? error.message : String(error),
        );
        return {
          accepted: false,
          reasonCode: "workspace_hooks_trust_store_corrupt" as const,
        };
      }
      this.telemetry.decisionAccepted(target, decision, {
        ...(applied.grantedRecordCount === undefined
          ? {}
          : { grantedRecordCount: applied.grantedRecordCount }),
        requestEnabledCount: flow.request.items.filter(
          (item) => item.configuredEnabled,
        ).length,
      });
      const resolved = this.registry.resolve(target, decision);
      // applyDecision and registry.resolve not atoms — between the two
      // registry of deadline timer It is just triggering, flow Become timed_out, resolve return
      // superseded, so "trust has been dissolved" but it returns "the review has expired". Users re-test based on this; disruptive
      // I thought it didn’t work successfully — the same is the mistake
      // of the mistake.
      //
      // The decision is in force (permanent) Trust It has been shut down, so according to accepted Return and Delivery
      // Settled, The front end is set to the fixed state; resolve The rejection only indicates that flow It was occupied by another final,
      // It is not a failure of authorization. it is just a good thing: not to say that the unauthorized is authorized.
      if (!resolved.accepted) {
        // Keep the observation: flow It has been occupied by another final (usually deadline It is just triggered).
        this.telemetry.responseRejected(target, resolved.reasonCode);
      }
      await this.host.emit({
        type: SessionEventType.WorkspaceHookReviewSettled,
        payload: { interactionId: target.interactionId, state: "resolved" },
      });
      // The soft door prohibited:settle After re-evaluation pending state,Notification of the projection level update
      await this.emitAdmissionUpdatedAfterMutation();
      // In line by line Trust It is not possible to let the other items to be examined together lose the operating entrance generation settle after that,
      // If there is still pending Release immediately the following immutable generation; Trusted to perform Settings
      // After the update disappears, the other lines continue to operate.
      await this.refreshPendingFlow(snapshot);
      return resolved.accepted
        ? resolved
        : {
            accepted: true as const,
            reviewItemIds: [...validation.reviewItemIds],
          };
    });
  }

  toggle(
    target: WorkspaceHookReviewTarget,
    reviewItemId: string,
    enabled: boolean,
  ): Promise<
    WorkspaceHookReviewCommandResult & {
      request?: WorkspaceHookReviewRequestPayload;
    }
  > {
    return this.enqueueMutation(async () => {
      const validation = this.registry.validate(target, {
        action: "trust_selected",
        reviewItemIds: [reviewItemId],
      });
      if (!validation.accepted) return validation;
      const currentSnapshot = this.admission.getCurrentSnapshot();
      const entry = currentSnapshot.hooks.find(
        (item) => item.reviewItemId === reviewItemId,
      );
      if (!entry?.editable) {
        return {
          accepted: false,
          reasonCode: "workspace_hooks_snapshot_mismatch" as const,
        };
      }
      let writeCommitted = false;
      let nextSnapshot: WorkspaceHookBundleSnapshot;
      try {
        nextSnapshot = await this.mutation.toggle(
          { snapshot: currentSnapshot, reviewItemId, enabled },
          () => {
            writeCommitted = true;
            this.admission.invalidate("workspace_hooks_config_rebuild_failed");
          },
        );
        this.admission.replaceSnapshot(nextSnapshot);
      } catch (error) {
        if (!writeCommitted) {
          // Naked catch has given mutation port All failures are recorded
          // config_write_failed — what happened before writing snapshot
          // mismatch (review after
          // bundle has changed/discovery The user is re-testing"Writing"It always fails and hides the real cause.
          // by WorkspaceHookMutationError.code and the transmission; telemetry Added cause Easy to locate.
          const isMutationError =
            error instanceof WorkspaceHookMutationError ||
            (error instanceof Error &&
              error.name === "WorkspaceHookMutationError");
          const mutationCode = isMutationError
            ? ((error as WorkspaceHookMutationError)
                .code as WorkspaceHookReasonCode)
            : ("workspace_hooks_config_write_failed" as const);
          this.telemetry.toggleFailure(
            target.bundleDigest,
            mutationCode,
            error instanceof Error ? error.message : String(error),
          );
          return {
            accepted: false,
            reasonCode: mutationCode as WorkspaceHookReasonCode,
          };
        }
        this.telemetry.toggleFailure(
          target.bundleDigest,
          "workspace_hooks_config_rebuild_failed",
        );
        this.registry.fail(target, "workspace_hooks_config_rebuild_failed");
        await this.host.emit({
          type: SessionEventType.WorkspaceHookReviewSettled,
          payload: {
            interactionId: target.interactionId,
            state: "configuration_error",
            reasonCode: "workspace_hooks_config_rebuild_failed",
          },
        });
        return {
          accepted: false,
          reasonCode: "workspace_hooks_config_rebuild_failed" as const,
        };
      }

      const nextFlow = await this.refreshPendingFlow(nextSnapshot);
      // The soft door prohibited:toggle rebuilt bundle After re-evaluation pending state
      await this.emitAdmissionUpdatedAfterMutation();
      return {
        accepted: true,
        reviewItemIds: [reviewItemId],
        ...(nextFlow ? { request: nextFlow.request } : {}),
      };
    });
  }

}
