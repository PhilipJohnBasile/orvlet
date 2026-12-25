import type { V4ComposerDraft } from "@/v4/composer/composerDraftStore.js";
import {
  submissionModeSchema,
  type SessionConfigState,
  type SubmissionMode,
} from "@orvlet/shared/orvlet-protocol-v4";

/**
 * Applies a Full access grant that the user chose in this task's permission panel.
 *
 * The grant is applied once per interaction ID, and only while the session config still reports
 * `yolo`: a grant marker that outlived a later mode change (for example the user switched back to
 * "Ask before changes") must never move the draft back into Full access, even if the draft lost
 * its `lastPermissionGrantId` (cleared scope, storage failure).
 */
export function applyComposerPermissionGrant(
  draft: V4ComposerDraft,
  config: Pick<Partial<SessionConfigState>, "mode" | "permissionGrant">,
): V4ComposerDraft {
  const grant = config.permissionGrant;
  if (!grant || config.mode !== "yolo" || draft.lastPermissionGrantId === grant.interactionId) {
    return draft;
  }
  return { ...draft, mode: "yolo", lastPermissionGrantId: grant.interactionId };
}

/**
 * Mode used to seed a task draft from outside the draft's own scope (session snapshot or the
 * workspace's last submission). Full access is never inherited; plan is a separate toggle.
 */
export function seedComposerDraftMode(mode: unknown): Exclude<SubmissionMode, "yolo" | "plan"> {
  const parsed = submissionModeSchema.safeParse(mode);
  return parsed.success && parsed.data !== "yolo" && parsed.data !== "plan" ? parsed.data : "build";
}
