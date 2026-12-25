// Moved to @orvlet/shared/command-sandbox-spawn so the Host's recipe checks use the same sandbox
// (specs/recipes.md); re-exported here for the agent's Bash tool.
export {
  COMMAND_SANDBOX_HOME_CACHE_SEGMENTS,
  planCommandSandboxPaths,
  realOrSelf,
  resolveGitDirectories,
  type CommandSandboxPathPlan,
  type CommandSandboxPathPlanInput,
} from "@orvlet/shared/command-sandbox-spawn";
