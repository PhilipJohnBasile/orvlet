// Hardened Git (specs/git-hardening.md): the one entry point for every Git process Orvlet starts.
export {
  ALWAYS_CONFIG,
  READ_CONFIG,
  isExecutingConfigKey,
  isExecutingEntry,
  perNameOverrides,
  planHardenedGit,
  untrustedUserActionOverrides,
  type ConfigPair,
  type GitConfigEntry,
  type GitConfigScope,
  type GitTrust,
  type GitVersion,
  type HardenedGitPlan,
  type HardenedGitPlanInput,
  type RepositoryGitProfile,
  type WatchedFile,
} from "./policy.js";
export { movedWorkTree, realWorkTree } from "./worktree.js";
export { discoverSubmodules, gitDirectoryOf, MAX_SUBMODULES, parseCommonDirectory, parseGitFile } from "./submodules.js";
export { HardenedGitRefusedError, injectSubcommandFlags, isReadOnlyGitCommand, subcommandIndex } from "./subcommand.js";
export {
  assertProfileCurrent,
  clearRepositoryGitProfileCache,
  GitConfigurationUnreadableError,
  includeTargets,
  parseConfigList,
  profileIsCurrent,
  readRepositoryGitProfile,
  scanEnvironment as gitDiscoveryEnvironment,
  type GitExec,
  type GitExecResult,
} from "./profile.js";
export {
  inspectRepositoryTrust,
  referencedPathWords,
  trustDigest,
  type GitRepositoryTrustInspection,
  type GitRepositoryTrustItem,
} from "./inspection.js";
export {
  execGitFile,
  GIT_REPOSITORY_TRUST_REQUIRED,
  GitRepositoryTrustRequiredError,
  hardenedEnvOverlay,
  inspectHardenedGitRepository,
  parseGitVersion,
  prepareHardenedGit,
  resolveHardenedGitBinary,
  runHardenedGit,
  trustTarget,
  type GitRepositoryTrustDecision,
  type GitRepositoryTrustResolver,
  type GitRepositoryTrustTarget,
  type HardenedGitOptions,
  type HardenedGitRunOptions,
  type PreparedHardenedGit,
} from "./run.js";
