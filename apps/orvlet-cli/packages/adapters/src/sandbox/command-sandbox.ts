// Moved to @orvlet/shared/command-sandbox-spawn so the Host's recipe checks use the same sandbox
// (specs/recipes.md); re-exported here for the agent's Bash tool.
export {
  prepareSandboxedSpawn,
  type CommandSandboxWrapInput,
  type SandboxedSpawn,
} from "@orvlet/shared/command-sandbox-spawn";
