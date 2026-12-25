// When the draft composer restores a saved draft (specs/cloud-runner-sessions.md, "Desktop: Move to
// runner", step 5). The restore belongs to a change of workspace or draft scope; an effect re-run
// caused only by new callback identities keeps the editor's current text, so text an external
// request inserted (Move to runner, Quick Entry, suggested tasks) is never replaced by an older or
// empty saved draft while the composer stays on the same draft.

/** The workspace and draft scope a restore belongs to. */
export function composerDraftRestoreTargetKey(
  workspacePath: string,
  workspaceIdentity: string | undefined,
  draftScopeId: string,
): string {
  return `${workspacePath}\u0000${workspaceIdentity ?? ""}\u0000${draftScopeId}`;
}

/** Whether the saved draft must be restored now: the target changed or was never restored. */
export function shouldRestoreComposerDraft(input: {
  targetChanged: boolean;
  targetKey: string;
  restoredTargetKey: string | null;
}): boolean {
  return input.targetChanged || input.restoredTargetKey !== input.targetKey;
}

/**
 * Apply a deferred restore only if neither the user nor an external insertion has edited the
 * target since its saved draft was read.
 */
export function shouldApplyScheduledDraftRestore(input: {
  insertRevisionAtSchedule: number;
  insertRevisionNow: number;
}): boolean {
  return input.insertRevisionAtSchedule === input.insertRevisionNow;
}
