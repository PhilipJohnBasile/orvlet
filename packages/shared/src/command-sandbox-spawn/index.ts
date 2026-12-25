// Node-only builders that wrap a command in the OS command sandbox (specs/command-sandbox.md).
// One implementation shared by the agent's Bash tool (@orvlet/adapters/sandbox) and the Host's
// recipe success checks (specs/recipes.md).
export { buildBubblewrapArgs } from "./bubblewrap-args.js";
export { makeCloneGitPrivate, type PrivateGitDirResult } from "./private-git-dir.js";
export {
  prepareSandboxedSpawn,
  type CommandSandboxWrapInput,
  type SandboxedSpawn,
} from "./command-sandbox.js";
export {
  COMMAND_SANDBOX_HOME_CACHE_SEGMENTS,
  planCommandSandboxPaths,
  privateTemporaryEnv,
  realOrSelf,
  resolveGitDirectories,
  type CommandSandboxPathPlan,
  type CommandSandboxPathPlanInput,
} from "./sandbox-paths.js";
export {
  PROVIDER_HOST_DENY_RULES,
  SANDBOX_EXEC_PATH,
  TERMINAL_HOST_DENY_RULES,
  buildOfflineSeatbeltProfile,
  buildSeatbeltProfile,
  seatbeltCommandPrefix,
  type SeatbeltProfile,
} from "./seatbelt-profile.js";
export {
  CONFIG_INHERITANCE_USER_FILES,
  CONFIG_INHERITANCE_USER_FOLDERS,
  ORVLET_PRIVATE_STATE_DENY_RULES,
  ORVLET_STORAGE_WRITABLE_SUBFOLDERS,
  buildPrivateStateSeatbeltProfile,
  createPrivateStateRulesCache,
  foldedLiteral,
  orvletStorageRoots,
  orvletPrivateStateLocations,
  privateStateSeatbeltRules,
  type OrvletDesktopPrivateArea,
  type OrvletPrivateStateLocations,
  type OrvletWriteProtectedArea,
} from "./private-state-rules.js";
export {
  compileDenyReadSeatbeltRules,
  privateStateGuardedLaunch,
  resolveCommandSandboxCandidateKeys,
  type PrivateStateGuardLaunchOptions,
} from "./private-state-guard-launch.js";
export {
  guardedFileRequest,
  guardedWriteFile,
  mkdirGuarded,
  usesGuardedWriter,
  writeFileGuarded,
  type GuardedFileRequest,
  type GuardedWriteOptions,
} from "./guarded-writer.js";
export {
  PrivateStateWriteRefusedError,
  assertNotHardLinked,
  assertParentUnchanged,
  assertPrivateStateWriteAllowed,
  realParentOf,
} from "./private-state-write-guard.js";
