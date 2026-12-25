export interface ComposerGitSnapshot {
  branchName: string | null;
  changedFilesCount: number;
}

export interface StaleComposerNoticeState {
  kind: "branch-changed" | "workspace-drifted";
  key: string;
  fromBranch: string | null;
  toBranch: string | null;
  changedFilesDelta: number;
}

export function detectStaleComposerContext({
  baseline,
  current,
  dismissedKey,
}: {
  baseline: ComposerGitSnapshot | null;
  current: ComposerGitSnapshot | null;
  dismissedKey: string | null;
}): StaleComposerNoticeState | null {
  if (!baseline || !current) return null;

  if (baseline.branchName && current.branchName && baseline.branchName !== current.branchName) {
    const key = `branch:${baseline.branchName}->${current.branchName}`;
    if (dismissedKey === key) return null;
    return {
      kind: "branch-changed",
      key,
      fromBranch: baseline.branchName,
      toBranch: current.branchName,
      changedFilesDelta: current.changedFilesCount - baseline.changedFilesCount,
    };
  }

  const delta = current.changedFilesCount - baseline.changedFilesCount;
  if (Math.abs(delta) >= 3) {
    const key = `files:${current.branchName ?? "detached"}:${baseline.changedFilesCount}->${current.changedFilesCount}`;
    if (dismissedKey === key) return null;
    return {
      kind: "workspace-drifted",
      key,
      fromBranch: baseline.branchName,
      toBranch: current.branchName,
      changedFilesDelta: delta,
    };
  }

  return null;
}
