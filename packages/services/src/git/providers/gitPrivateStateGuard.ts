// The desktop's own Git runs under the private-state guard on macOS (specs/command-sandbox.md,
// "Private-state guard in Full access"): repository configuration written by an agent can name
// programs Git runs (fsmonitor, filters, textconv, hooks on commit), and none of them may read
// Orvlet's private state. fsmonitor is also switched off. While working offline the offline network
// rules are part of the same profile (a Seatbelt sandbox cannot be nested, so the offline guard does
// not wrap this spawn again).
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import {
  SANDBOX_EXEC_PATH,
  buildPrivateStateSeatbeltProfile,
  createPrivateStateRulesCache,
  seatbeltCommandPrefix,
} from "@orvlet/shared/command-sandbox-spawn";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";

// Orvlet's own Git removes task worktrees under the guard, so the entries of the writable storage
// subfolders are not fixed for it (specs/command-sandbox.md).
const RULES = createPrivateStateRulesCache({ agentCommands: false });

/** Configuration overrides for every Git the desktop runs. */
export const DESKTOP_GIT_SAFETY_ARGS: readonly string[] = ["-c", "core.fsmonitor=false"];

export async function guardedGitSpawn(
  binaryPath: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): Promise<{ file: string; args: string[] }> {
  const gitArgs = [...DESKTOP_GIT_SAFETY_ARGS, ...args];
  if (platform !== "darwin") return { file: binaryPath, args: gitArgs };
  if (!existsSync(SANDBOX_EXEC_PATH)) {
    throw new Error("The private-state guard is required on this Mac but sandbox-exec is not available; Git was not run.");
  }
  const home = process.env.ORVLET_DESKTOP_HOME_DIR?.trim() || homedir();
  const rules = await RULES.get(process.env, home);
  const offline = currentOfflineModeState()?.isOffline() === true;
  return {
    file: SANDBOX_EXEC_PATH,
    args: [...seatbeltCommandPrefix(buildPrivateStateSeatbeltProfile(rules, { offline })), binaryPath, ...gitArgs],
  };
}
