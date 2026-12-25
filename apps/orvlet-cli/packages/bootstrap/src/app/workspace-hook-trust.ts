import { createDefaultFileWorkspaceHookTrustStore } from "@orvlet/adapters/storage";
import {
  InMemoryWorkspaceHookPolicyProvider,
  WorkspaceHookTrustCoordinator,
  createWorkspaceHookRuntimeAdmission,
  emitWorkspaceHookTelemetry,
  type WorkspaceHookAdmissionState,
  type WorkspaceHookReviewTarget,
  type WorkspaceHookRuntimeAdmissionPort,
  type WorkspaceHookPolicyProvider,
} from "@orvlet/core";
import { SessionEventType } from "@orvlet/contracts";
import type {
  Logger,
  SessionId,
  WorkspaceHookBundleSnapshot,
  WorkspaceHookPolicy,
  WorkspaceHookAdmissionUpdatedPayload,
} from "@orvlet/contracts";
import type {
  WorkspaceHookReviewDecision,
  WorkspaceHookReviewRequestPayload,
  WorkspaceHookTrustRevokeTarget,
} from "@orvlet/shared/orvlet-protocol-v4";
import {
  readWorkspaceHookScriptState,
  type WorkspaceHookRuntimeRoot,
} from "@orvlet/shared/workspace-hook-discovery";
import {
  WorkspaceHookReviewController,
  type WorkspaceHookReviewCommandResult,
  type WorkspaceHookReviewHostPort,
  type WorkspaceHookReviewLifecycleEvent,
} from "./workspace-hook-review-controller.js";
import { createWorkspaceHookReviewMutationPort } from "./workspace-hook-review-mutation.js";
import type { resolveHookInheritance } from "./workspace-hook-inheritance.js";
import type { WorkspaceHookReviewHostContext } from "./types.js";

interface WorkspaceHookRuntimeSecurity {
  admission: WorkspaceHookRuntimeAdmissionPort;
  snapshot: WorkspaceHookBundleSnapshot;
  /**
   * The trust store document and the coordinator's persistentRecords are a per-session in-memory mirror, loaded only once
   * when the session is created. When a no-confidence (no confidence) task's pretrust writes the document directly and
   * returns, the running session's coordinator does not update records or bump revision—already trusted Hooks continue
   * to be rejected and the banner pendingCount keeps its old value. After pretrust authorization succeeds, this method
   * must be called to re-upload the document content into this session's coordinator and restart the admission state,
   * so that the respond path within the task matches.
   */
  reloadTrust(): Promise<void>;
  /** Soft gate disabled: audit on demand, safely no-op when nothing is pending. */
  requestReview(target: {
    workspaceIdentity: string;
    bundleDigest: string;
  }): Promise<WorkspaceHookReviewCommandResult>;
  respond(
    target: WorkspaceHookReviewTarget,
    decision: WorkspaceHookReviewDecision,
  ): Promise<WorkspaceHookReviewCommandResult>;
  toggle(
    target: WorkspaceHookReviewTarget,
    reviewItemId: string,
    enabled: boolean,
  ): Promise<
    WorkspaceHookReviewCommandResult & {
      request?: WorkspaceHookReviewRequestPayload;
    }
  >;
  revoke(
    target: WorkspaceHookReviewTarget,
    reviewItemIds: readonly string[],
  ): Promise<WorkspaceHookReviewCommandResult>;
  revokeCurrent(target: WorkspaceHookTrustRevokeTarget): Promise<WorkspaceHookReviewCommandResult>;
}

export function createWorkspaceHookRuntimeSecurity(input: {
  appVersion?: string;
  emitAdmissionEvent?: (event: {
    type: typeof SessionEventType.WorkspaceHookAdmissionUpdated;
    payload: WorkspaceHookAdmissionUpdatedPayload;
  }) => Promise<void>;
  emitReviewEvent?: (event: WorkspaceHookReviewLifecycleEvent) => Promise<void>;
  logger: Logger;
  projectConfigPath?: string;
  policy?: WorkspaceHookPolicy;
  policyProvider?: WorkspaceHookPolicyProvider;
  reviewHost?: WorkspaceHookReviewHostContext;
  workspaceHookTrustEnabled?: boolean;
  runtimeRoot: WorkspaceHookRuntimeRoot;
  sessionId: SessionId;
  snapshot?: WorkspaceHookBundleSnapshot;
  inheritance?: Awaited<ReturnType<typeof resolveHookInheritance>>;
  userConfigPath: string;
  workingDirectory: string;
  /** Tests inject a temporary HOME; in production this is unavailable and the trust store falls back to the real ~/.orvlet/security. */
  homeDir?: string;
}): WorkspaceHookRuntimeSecurity | undefined {
  if (!input.snapshot) return undefined;
  const policyProvider =
    input.policyProvider ?? new InMemoryWorkspaceHookPolicyProvider(input.policy);
  // During rollout, it must keep the old hard block while closed and not read the existing trust store; trust documents are retained.
  // It is easy to keep using the choices the user already made after the switch is reopened.
  const trustEnabled = input.workspaceHookTrustEnabled === true;
  const store = trustEnabled
    ? createDefaultFileWorkspaceHookTrustStore({
        userConfigPath: input.userConfigPath,
        ...(input.homeDir ? { homeDir: input.homeDir } : {}),
      })
    : undefined;
  const link = input.inheritance;
  const coordinator = new WorkspaceHookTrustCoordinator({
    coordinatorEpoch: crypto.randomUUID(),
    policyProvider,
    ...(store ? {
      async verifyDirectGrant(workspace, digest, signal) {
        return (await store).hasGrant(workspace, digest, signal);
      },
    } : {}),
    ...(link && store && link.workspaceIdentity === input.snapshot.workspaceIdentity ? {
      inheritance: {
        workspaceIdentity: link.workspaceIdentity,
        sourceIdentity: link.sourceIdentity,
        async verify(cwd, digest, signal) {
          if (signal?.aborted || !await link.matches(cwd)) return false;
          return (await store).hasGrant(link.sourceIdentity, digest, signal);
        },
      },
    } : {}),
  });
  const ready = trustEnabled
    ? loadWorkspaceHookTrustStore({
        coordinator,
        logger: input.logger,
        store: store as NonNullable<typeof store>,
      })
    : Promise.resolve();
  let controller: WorkspaceHookReviewController | undefined;
  // The soft gate forbids: onAdmissionStateChanged → emitting the WorkspaceHookAdmissionUpdated session event.
  // After activate() finishes evaluating, replaceSnapshot will trigger, writing the projection snapshot field.
  const onAdmissionStateChanged: ((state: WorkspaceHookAdmissionState) => void) | undefined =
    input.emitAdmissionEvent
      ? (state) => {
          void input.emitAdmissionEvent!({
            type: SessionEventType.WorkspaceHookAdmissionUpdated,
            payload: {
              pendingCount: state.pendingCount,
              bundleDigest: state.bundleDigest,
              ...(state.workspaceIdentity ? { workspaceIdentity: state.workspaceIdentity } : {}),
            },
          }).catch((error: unknown) => {
            input.logger.warn("Failed to emit WorkspaceHookAdmissionUpdated", {
              errorType: error instanceof Error ? error.name : typeof error,
              event: "workspace_hook.admission_event_emit_failed",
              module: "bootstrap.workspace_hook_trust",
            });
          });
        }
      : undefined;
  const admission = createWorkspaceHookRuntimeAdmission({
    coordinator,
    enabled: trustEnabled,
    logger: input.logger,
    ready,
    ...(onAdmissionStateChanged ? { onAdmissionStateChanged } : {}),
    readScriptState: readWorkspaceHookScriptState,
    snapshot: input.snapshot,
  });

  if (trustEnabled && input.reviewHost && input.emitReviewEvent) {
    const host: WorkspaceHookReviewHostPort = {
      ...input.reviewHost,
      emit: input.emitReviewEvent,
    };
    controller = new WorkspaceHookReviewController({
      admission,
      appVersion: input.appVersion,
      coordinator,
      host,
      logger: input.logger,
      mutation: createWorkspaceHookReviewMutationPort({
        workingDirectory: input.workingDirectory,
        workspaceIdentity: input.snapshot.workspaceIdentity,
        projectConfigPath: input.projectConfigPath,
        runtimeRoot: input.runtimeRoot,
      }),
      sessionId: input.sessionId,
      store: store as NonNullable<typeof store>,
    });
  }

  const unavailable = (): WorkspaceHookReviewCommandResult => ({
    accepted: false,
    reasonCode: trustEnabled
      ? "workspace_hooks_require_trust_capable_host"
      : "workspace_hooks_feature_disabled",
  });
  return {
    admission,
    snapshot: input.snapshot,
    reloadTrust: async () => {
      if (!trustEnabled || !store) return;
      await loadWorkspaceHookTrustStore({ coordinator, logger: input.logger, store });
      // replacePersistentTrustRecords already bumps the revision and empties the evaluation cache;
      // activate and retry (by waiting for ready again, re-evaluating and rebooting the admission state
      // (pendingCount === 0 is also used to clean up the banner).
      await admission.activate("resume");
    },
    requestReview: (target) =>
      controller ? controller.requestReview(target) : Promise.resolve(unavailable()),
    respond: (target, decision) =>
      controller ? controller.respond(target, decision) : Promise.resolve(unavailable()),
    toggle: (target, reviewItemId, enabled) =>
      controller
        ? controller.toggle(target, reviewItemId, enabled)
        : Promise.resolve(unavailable()),
    revoke: (target, reviewItemIds) =>
      controller ? controller.revoke(target, reviewItemIds) : Promise.resolve(unavailable()),
    revokeCurrent: (target) =>
      controller ? controller.revokeCurrent(target) : Promise.resolve(unavailable()),
  };
}

async function loadWorkspaceHookTrustStore(input: {
  coordinator: WorkspaceHookTrustCoordinator;
  logger: Logger;
  store: ReturnType<typeof createDefaultFileWorkspaceHookTrustStore>;
}): Promise<void> {
  try {
    const loaded = await (await input.store).load();
    input.coordinator.replacePersistentTrustRecords(loaded.records, {
      status: loaded.status,
      ...(loaded.status === "corrupt" ? { recoveredCorruptPath: loaded.recoveredCorruptPath } : {}),
    });
  } catch (error) {
    input.coordinator.replacePersistentTrustRecords([], { status: "corrupt" });
    emitWorkspaceHookTelemetry(input.logger, "workspace_hook.trust_store_failure", {
      reasonCode: "workspace_hooks_trust_store_corrupt",
    });
    input.logger.warn("Workspace Hook Trust store bootstrap failed closed", {
      errorType: error instanceof Error ? error.name : typeof error,
      event: "workspace_hook.trust_store.bootstrap_failed",
      module: "bootstrap.workspace_hook_trust",
      reasonCode: "workspace_hooks_trust_store_corrupt",
      status: "completed",
    });
  }
}
