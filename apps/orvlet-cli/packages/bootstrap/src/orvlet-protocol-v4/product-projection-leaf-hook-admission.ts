import { ProductProjectionPermissionEventsMethods } from "./product-projection-leaf-permission-events.js";
import type {
  SessionEvent,
  WorkspaceHookAdmissionUpdatedPayload,
  WorkspaceHookReviewRequestedPayload,
  WorkspaceHookReviewSettledPayload,
  WorkspaceHookReviewSupersededPayload,
} from "@orvlet/contracts";
import {
  type ConversationDelta,
  type PendingInteraction,
  workspaceHookReviewRequestPayloadSchema,
} from "@orvlet/shared/orvlet-protocol-v4";
import { verdictWorkspaceHookReviewRequest } from "@orvlet/shared/workspace-hook-review-monotonicity";


export abstract class ProductProjectionHookAdmissionMethods extends ProductProjectionPermissionEventsMethods {

  protected override onWorkspaceHookReviewRequested(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as WorkspaceHookReviewRequestedPayload;
    const request = workspaceHookReviewRequestPayloadSchema.parse(payload.request);
    const current = this.snapshot.pendingInteractions.find(
      (item) => item.payload.kind === "workspaceHookReview",
    );
    if (current?.payload.kind === "workspaceHookReview") {
      const verdict = verdictWorkspaceHookReviewRequest(current.payload, request);
      // by trans flow Only in onSessionResumed It is old review After taking ( epoch Applied strategy
      // onSessionResumed); The rest stale/replay/conflict No cover or extension of the current authority.
      if (verdict !== "same_flow_advance") {
        return [];
      }
    }
    const interaction: PendingInteraction = {
      interactionId: request.interactionId,
      kind: "workspaceHookReview",
      anchorRowId: null,
      createdAt: request.createdAt,
      payload: request,
    };
    // same flow of higher generation is the only legal replacement; Runtime Restarted transition flow Acceptance must be passed first
    // SessionResumed Clean old authority. There is still atom replacement, avoiding historical abnormal states remaining many review.
    const pendingInteractions = this.snapshot.pendingInteractions.filter(
      (item) => item.payload.kind !== "workspaceHookReview",
    );
    pendingInteractions.push(interaction);
    return [{ op: "state.updated", patch: { pendingInteractions } }];
  }

  protected override onWorkspaceHookReviewSettled(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as WorkspaceHookReviewSettledPayload;
    return this.removeWorkspaceHookReview(payload.interactionId);
  }

  protected override onWorkspaceHookReviewSuperseded(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as WorkspaceHookReviewSupersededPayload;
    return this.removeWorkspaceHookReview(payload.interactionId);
  }

  protected override removeWorkspaceHookReview(interactionId: string): ConversationDelta[] {
    const pendingInteractions = this.snapshot.pendingInteractions.filter(
      (item) =>
        !(item.payload.kind === "workspaceHookReview" && item.interactionId === interactionId),
    );
    return pendingInteractions.length === this.snapshot.pendingInteractions.length
      ? []
      : [{ op: "state.updated", patch: { pendingInteractions } }];
  }

  /**
   * The soft door prohibited:Processed WorkspaceHookAdmissionUpdated The incident.
   *
   * pendingCount > 0 → Writing snapshot.workspaceHookAdmission(The tip appears);
   * pendingCount === 0 → put it null(The message disappears).
   */
  protected override onWorkspaceHookAdmissionUpdated(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as WorkspaceHookAdmissionUpdatedPayload;
    const workspaceHookAdmission =
      payload.pendingCount === 0
        ? null
        : {
            pendingCount: payload.pendingCount,
            bundleDigest: payload.bundleDigest,
            ...(payload.workspaceIdentity ? { workspaceIdentity: payload.workspaceIdentity } : {}),
          };
    return [{ op: "state.updated", patch: { workspaceHookAdmission } }];
  }
}
