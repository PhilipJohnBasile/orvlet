// Moved to @orvlet/shared/command-sandbox-spawn so the Host's recipe checks use the same sandbox
// (specs/recipes.md); re-exported here for the agent's Bash tool.
export {
  SANDBOX_EXEC_PATH,
  buildSeatbeltProfile,
  seatbeltCommandPrefix,
  type SeatbeltProfile,
} from "@orvlet/shared/command-sandbox-spawn";
