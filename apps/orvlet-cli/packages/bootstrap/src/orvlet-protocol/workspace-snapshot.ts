// Working-tree snapshots of interrupted turns (specs/interrupted-turns.md, "Working-tree snapshots
// and Restore files"). A snapshot is a Git commit object built from a temporary copy of the index,
// limited to the project folder, so the user's index, branches and stash are never touched. Every
// Git call runs with the user's global and system configuration off, `.gitattributes` off
// (GIT_ATTR_SOURCE is the empty tree, so no filter, end-of-line, ident or encoding conversion
// applies and files keep their exact bytes), hooks directory off, no submodule recursion and no
// network. A repository whose own configuration names a program (including hooks defined in
// configuration) or sets info/attributes gets no snapshot and no ref change. Restore writes only
// inside the project folder's real path, never follows a link and never deletes a file known under
// another letter case or Unicode form. Asynchronous I/O only.

export { SNAPSHOT_MAX_FILE_BYTES } from "./workspace-snapshot-contracts.js";
export { SNAPSHOT_MAX_UNTRACKED_FILES } from "./workspace-snapshot-contracts.js";
export { SNAPSHOT_MAX_UNTRACKED_BYTES } from "./workspace-snapshot-contracts.js";
export { SNAPSHOT_MAX_UNCAPTURED_LISTED } from "./workspace-snapshot-contracts.js";
export { readUncapturedPaths } from "./workspace-snapshot-capture.js";
export type { WorkspaceSnapshot } from "./workspace-snapshot-contracts.js";
export type { WorkspaceSnapshotChange } from "./workspace-snapshot-contracts.js";
export { resetGitExecutableForTests } from "./workspace-snapshot-git.js";
export { WorkspaceSnapshotRefusedError } from "./workspace-snapshot-contracts.js";
export { executingConfigKeys } from "./workspace-snapshot-git.js";
export { scopePathspec } from "./workspace-snapshot-paths.js";
export { gitWorkTreeRoot } from "./workspace-snapshot-git.js";
export { captureWorkspaceSnapshot } from "./workspace-snapshot-capture.js";
export { diffWorkspaceSnapshots } from "./workspace-snapshot-capture.js";
export { captureWorkspaceTree, diffWorkspaceTreePatch, diffWorkspaceTreesWithCounts, excludeHeadMovementChanges, readHeadCommit } from "./workspace-snapshot-capture.js";
export type { RestoreWorkspaceResult } from "./workspace-snapshot-contracts.js";
export type { WorkspaceRestorePlan } from "./workspace-snapshot-contracts.js";
export { WorkspaceRestoreRefusedError } from "./workspace-snapshot-contracts.js";
export { planWorkspaceRestore } from "./workspace-snapshot-restore.js";
export { applyWorkspaceRestore } from "./workspace-snapshot-restore.js";
export { restoreWorkspaceSnapshot } from "./workspace-snapshot-restore.js";
export { pinWorkspaceSnapshot } from "./workspace-snapshot-refs.js";
export { unpinWorkspaceSnapshots } from "./workspace-snapshot-refs.js";
export { SNAPSHOT_REF_MAX_AGE_MS } from "./workspace-snapshot-refs.js";
export { pruneWorkspaceSnapshotRefs } from "./workspace-snapshot-refs.js";
