/**
 * The review just completed (`yes` review → `none` review — the "jump").
 *
 * A trust mutation at runtime may come from another capable attachment; once the review settles,
 * the store clears the binding, and this transition can replace a static trust update.
 *
 * You cannot simply check "nothing active right now" during review: that is equally true on first load, and would trigger an initialization once
 * that races against it.
 */
export function didWorkspaceHookReviewSettle(input: {
  previousInteractionId: string | undefined;
  currentInteractionId: string | undefined;
}): boolean {
  return input.previousInteractionId !== undefined && input.currentInteractionId === undefined;
}

/**
 * reasonCode → i18n key mapping.
 *
 * A rejected trust/revoke command would render the raw reasonCode
 * (such as workspace_hooks_review_superseded) directly to users — unreadable to both Chinese-speaking and English-speaking users.
 * A missing key would render the raw id to the UI. This mapping focuses on display: an unknown code returns
 * a generic "operation was rejected" instead of the raw id, avoiding leakage of internal text.
 */
const WORKSPACE_HOOK_REASON_CODE_MESSAGE_IDS: Record<string, string> = {
  workspace_hooks_review_superseded: "settings.hooks.review.reason.review_superseded",
  workspace_hooks_snapshot_mismatch: "settings.hooks.review.reason.snapshot_mismatch",
  workspace_hooks_bundle_changed: "settings.hooks.review.reason.bundle_changed",
  workspace_hooks_config_unreadable: "settings.hooks.review.reason.config_unreadable",
  workspace_hooks_config_write_failed: "settings.hooks.review.reason.config_write_failed",
  workspace_hooks_config_rebuild_failed: "settings.hooks.review.reason.config_rebuild_failed",
  workspace_hooks_trust_store_corrupt: "settings.hooks.review.reason.trust_store_corrupt",
  workspace_hooks_blocked_by_policy: "settings.hooks.review.reason.blocked_by_policy",
  workspace_hooks_policy_requires_pretrust: "settings.hooks.review.reason.policy_requires_pretrust",
  workspace_hooks_interaction_timeout: "settings.hooks.review.reason.interaction_timeout",
  workspace_hooks_require_trust_capable_host: "settings.hooks.review.reason.host_unavailable",
};

const WORKSPACE_HOOK_REASON_CODE_FALLBACK_ID = "settings.hooks.review.reason.rejected";

export function resolveWorkspaceHookReasonCodeMessageId(reasonCode: string | undefined): string {
  if (!reasonCode) return WORKSPACE_HOOK_REASON_CODE_FALLBACK_ID;
  return (
    WORKSPACE_HOOK_REASON_CODE_MESSAGE_IDS[reasonCode] ?? WORKSPACE_HOOK_REASON_CODE_FALLBACK_ID
  );
}

/**
 * Determine whether a rejected command should be silently swallowed (without showing an error to the user).
 *
 * When the inline Trust button is clicked twice, a new commandId is generated each time.
 * The first click succeeds and the review flow ends (the store clears the binding); the second click's commandId
 * is verified as an ended flow and returns workspace_hooks_review_superseded. The panel must not treat it as
 * a real error shown to the user — the user's intent already succeeded; such an error is confusing and trains us to
 * distrust real superseded failures.
 *
 * Rule: stay silent only when the rejection is in the superseded category **and** there is no longer a live pending binding
 * locally (the review has been completed, the binding has been cleared/advanced). A real superseded (during the review
 * a batch of changes, the binding is still pending, the user must re-review) must be shown — hasLivePendingBinding
 * being true means do not stay silent.
 *
 * This function is pure and does not read the store — hasLivePendingBinding is supplied by the caller, taken from the
 * store snapshot after awaiting (see useWorkspaceHookInlineTrust).
 */
export function shouldSilenceStaleRejection(input: {
  reasonCode: string | undefined;
  hasLivePendingBinding: boolean;
}): boolean {
  if (input.reasonCode !== "workspace_hooks_review_superseded") return false;
  return !input.hasLivePendingBinding;
}
