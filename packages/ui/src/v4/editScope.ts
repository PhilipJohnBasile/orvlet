// What editing a sent prompt also affects (specs/conversation-actions.md, "Edit a sent prompt"):
// the later turns it removes and the files Reset chat + files would undo. Pure helpers shared by the
// timeline (which knows every loaded turn) and the turn group (which renders the edit controls).
import type { TurnHeaderRow } from "@orvlet/shared/orvlet-protocol-v4";

/** The turns after one turn, as far as the timeline has loaded them. */
export interface ConversationLaterTurns {
  count: number;
  /** A later turn has active file changes. */
  fileChanges: boolean;
  /** A later turn is running. */
  running?: boolean;
  /** A later turn has active file changes that cannot be undone now (no `canRewindFiles`). */
  rewindBlocked?: boolean;
  /** The task has a forkable latest answer, so a copy can be kept before an edit. */
  canKeepCopy: boolean;
}

export interface EditWorkspaceRewindAvailability {
  enabled: boolean;
  reason: "available" | "noFiles" | "reverted" | "running" | "unavailable";
  /** Turns after the edited one that an edit removes (0 for the latest prompt). */
  laterTurnCount?: number;
  /** Whether the removed later turns have file changes that Reset chat + files would undo. */
  laterTurnsChangeFiles?: boolean;
  /** Whether a copy can be kept first (the task has a forkable latest answer). */
  canKeepCopy?: boolean;
}

interface TurnUnitLike {
  turnId: string;
  header?: Pick<TurnHeaderRow, "fileChanges" | "actions">;
  isRunning?: boolean;
}

function hasActiveFileChanges(header: TurnUnitLike["header"]): boolean {
  const fileChanges = header?.fileChanges;
  return Boolean(fileChanges && fileChanges.files > 0 && fileChanges.state !== "reverted");
}

/** For each turn: how many turns follow it and whether any of them changed files that can be undone. */
export function computeLaterTurns(
  units: readonly TurnUnitLike[],
  canKeepCopy: boolean,
): Map<string, ConversationLaterTurns> {
  const result = new Map<string, ConversationLaterTurns>();
  let count = 0;
  let fileChanges = false;
  let running = false;
  let rewindBlocked = false;
  for (let index = units.length - 1; index >= 0; index -= 1) {
    const unit = units[index]!;
    result.set(unit.turnId, { count, fileChanges, canKeepCopy, running, rewindBlocked });
    if (hasActiveFileChanges(unit.header)) {
      fileChanges = true;
      if (unit.header?.actions?.canRewindFiles !== true) rewindBlocked = true;
    }
    if (unit.isRunning) running = true;
    if (unit.header) count += 1;
  }
  return result;
}

function sameLaterTurns(a: ConversationLaterTurns, b: ConversationLaterTurns): boolean {
  return (
    a.count === b.count &&
    a.fileChanges === b.fileChanges &&
    a.running === b.running &&
    a.rewindBlocked === b.rewindBlocked &&
    a.canKeepCopy === b.canKeepCopy
  );
}

/**
 * Reuses the previous entry object for every turn whose later-turn scope is unchanged, so the
 * memoized turn groups keep their props while another turn streams (specs/timeline-render-stability.md).
 */
export function reuseLaterTurns(
  previous: ReadonlyMap<string, ConversationLaterTurns> | undefined,
  next: Map<string, ConversationLaterTurns>,
): Map<string, ConversationLaterTurns> {
  if (!previous) return next;
  for (const [turnId, entry] of next) {
    const old = previous.get(turnId);
    if (old && sameLaterTurns(old, entry)) next.set(turnId, old);
  }
  return next;
}

/**
 * Whether Reset chat + files can run for an edit of this turn's prompt, and why not. The edited
 * turn and every later turn count together, because the runtime rewinds them as one.
 */
export function resolveEditWorkspaceRewindAvailability(
  unit: TurnUnitLike,
  laterTurns: ConversationLaterTurns | undefined,
): EditWorkspaceRewindAvailability {
  const scope = {
    laterTurnCount: laterTurns?.count ?? 0,
    laterTurnsChangeFiles: laterTurns?.fileChanges === true,
    canKeepCopy: laterTurns?.canKeepCopy === true,
  };
  const ownActive = hasActiveFileChanges(unit.header);
  if (unit.isRunning || laterTurns?.running === true) return { enabled: false, reason: "running", ...scope };
  if (!ownActive && !scope.laterTurnsChangeFiles) {
    const ownFiles = unit.header?.fileChanges?.files ?? 0;
    return { enabled: false, reason: ownFiles > 0 ? "reverted" : "noFiles", ...scope };
  }
  if ((ownActive && unit.header?.actions?.canRewindFiles !== true) || laterTurns?.rewindBlocked === true) {
    return { enabled: false, reason: "unavailable", ...scope };
  }
  return { enabled: true, reason: "available", ...scope };
}

/** Message id of the Reset chat + files tooltip line for this availability. */
export function editWorkspaceRewindTooltipId(availability: EditWorkspaceRewindAvailability | undefined): string {
  const reason = availability?.reason ?? "noFiles";
  const later = (availability?.laterTurnCount ?? 0) > 0;
  if (reason === "available" && later) {
    return `chat.edit.resetConversationAndFiles.availableLater.${availability?.laterTurnCount === 1 ? "one" : "other"}`;
  }
  if ((reason === "noFiles" || reason === "reverted" || reason === "unavailable") && later) {
    return `chat.edit.resetConversationAndFiles.${reason}Later`;
  }
  return `chat.edit.resetConversationAndFiles.${reason}`;
}

/**
 * Keeps a copy of the later turns (a fork at the latest answer) before an earlier prompt is edited.
 * Returns false, after `onFailure`, when there is nothing to fork, the fork is refused or it throws:
 * the edit is then not sent and the user is told (specs/conversation-actions.md).
 */
export async function keepCopyOfLaterTurns<T>(input: {
  target: T | null;
  fork: (target: T) => Promise<{ status: string; reasonCode?: string | undefined }>;
  onFailure: (detail: string) => void;
}): Promise<boolean> {
  if (input.target === null) {
    input.onFailure("no forkable answer");
    return false;
  }
  try {
    const ack = await input.fork(input.target);
    if (ack.status === "accepted" || ack.status === "duplicate") return true;
    input.onFailure(`${ack.status} ${ack.reasonCode ?? ""}`.trim());
  } catch (error) {
    input.onFailure(error instanceof Error ? error.message : String(error));
  }
  return false;
}

/** Message ids of the confirmation shown before an earlier prompt is edited. */
export function editEarlierPromptConfirmationIds(input: {
  laterTurnCount: number;
  workspaceMode: "preserve" | "rewind";
  laterTurnsChangeFiles: boolean;
  keepCopy: boolean;
}): { lines: string[]; confirm: string } {
  const plural = input.laterTurnCount === 1 ? "one" : "other";
  return {
    lines: [
      `chat.edit.earlier.removed.${plural}`,
      input.workspaceMode === "rewind"
        ? input.laterTurnsChangeFiles
          ? "chat.edit.earlier.filesUndone"
          : "chat.edit.earlier.noLaterFiles"
        : "chat.edit.earlier.filesKept",
      input.keepCopy ? "chat.edit.earlier.copyKept" : "chat.edit.earlier.notRecoverable",
    ],
    confirm: `chat.edit.earlier.confirm.${plural}`,
  };
}
