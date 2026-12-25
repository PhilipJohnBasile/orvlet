/**
 * Node-only shared utilities.
 *
 * This subpath must not be imported by renderer/browser bundles.
 */
export { acquireFileLock } from "./node/atomicFileLock.js";
export { scanOfficialPluginCacheRoots } from "./node/officialPluginCache.js";
export { migrateSubagentStateFile } from "./node/subagentMarkdownMigration.js";
export {
  assertMcpServerInstallAllowed,
  readExtensionAllowlistPolicy,
  resolveExtensionAllowlistPath,
} from "./node/extensionAllowlistFile.js";
export {
  atomicWritePrivateTextFile,
  backupCorruptFile,
  ensureSingleLink,
  withFileLock,
  type SharedFileLockOptions,
} from "./node/privateFilePersistence.js";
export { isPathInsideOrEqual, realPathStaysInside, realpathOrUndefined } from "./node/realPathContainment.js";
export {
  defaultKnownHostsFiles,
  knownHostsEntryMatches,
  parseKnownHosts,
  readSshKeyType,
  sshKeyFingerprint,
  SshKnownHosts,
  type HostKeyVerdict,
  type KnownHostsEntry,
  type KnownHostsFile,
  type SshKnownHostsOptions,
} from "./node/sshKnownHosts.js";

export { registerTaskStoreConnectionAdmission } from "./node/taskStoreConnectionAdmission.js";
// Moving a task to a runner (specs/cloud-runner-sessions.md): the files a handoff copies.
export { listGitVisibleFiles, selectHandoffFiles, type HandoffFileSelection } from "./node/handoffFiles.js";
export { scanWorkspaceEnvironmentForReviewer } from "./node/reviewerEnvironmentScanner.js";
export { openPersistentRecallCache } from "./node/engineRecallStore.js";
export { openLookasideStore, LookasideStore } from "./node/engineLookasideStore.js";
export {
  canonicalSecretSnapshotJson,
  clearOAuthSignInClaim,
  createOAuthGrantBinding,
  createOAuthSignInAttemptId,
  hasCoherentSignedInOAuthGrant,
  matchesOAuthCredentialGeneration,
  oauthGrantConflictMessage,
  oauthRefreshTokenDigest,
  oauthRevisionSecretMaterial,
  oauthSignInCommitConflictMessage,
  readOAuthSignInClaim,
  rotateOAuthGrantBinding,
  withOAuthTransitionLock,
  writeOAuthSignInClaim,
  type OAuthBoundAccountShape,
  type OAuthCredentialGeneration,
  type OAuthSignInAttemptSnapshot,
} from "./node/oauthGrantBinding.js";
export {
  accountSecretTransitionConflictMessage,
  accountSecretTransitionFilePath,
  beginAccountSecretTransition,
  clearAccountSecretTransition,
  computeAccountSecretBinding,
  hasIncompleteAccountSecretTransition,
} from "./node/accountSecretBinding.js";
