// User-initiated version check and update of an external agent (specs/external-agents.md, "Version
// and update", row 3116). Nothing here runs on a timer or at startup: the version command runs when the
// user opens the agent's card, and the update command runs only after the user confirmed the exact
// command line. A failure shows the command's own output.
import { spawn } from "node:child_process";

const VERSION_TIMEOUT_MS = 5_000;
const UPDATE_TIMEOUT_MS = 5 * 60_000;
const OUTPUT_LIMIT = 4_000;

export interface CommandResult {
  ok: boolean;
  /** The tail of the combined output. */
  output: string;
}

export function runBounded(
  executable: string,
  args: readonly string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<CommandResult> {
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    const finish = (ok: boolean, extra = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, output: `${output}${extra}`.slice(-OUTPUT_LIMIT).trim() });
    };
    const child = spawn(executable, [...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    const append = (chunk: Buffer) => {
      output = `${output}${chunk.toString("utf8")}`.slice(-OUTPUT_LIMIT * 2);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(false, "\nThe command did not finish in time and was stopped.");
    }, timeoutMs);
    child.on("error", (error) => finish(false, `\n${error.message}`));
    child.on("close", (code) => finish(code === 0));
  });
}

export async function readAgentVersion(executable: string, env: Record<string, string>): Promise<string | undefined> {
  const result = await runBounded(executable, ["--version"], env, VERSION_TIMEOUT_MS);
  if (!result.ok) return undefined;
  return result.output.split("\n")[0]?.trim().slice(0, 200) || undefined;
}

export function runAgentUpdate(executable: string, args: readonly string[], env: Record<string, string>): Promise<CommandResult> {
  return runBounded(executable, args, env, UPDATE_TIMEOUT_MS);
}
