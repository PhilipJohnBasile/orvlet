// `orvlet triage [--agent claude|codex] [--model m]` (specs/problem-triage.md): start the user's own agent
// CLI in this terminal with a local triage playbook, for when the app will not start. The playbook only
// points at files on this machine; nothing is uploaded and the agent is told to ask before fixing or posting.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RunContext } from "@orvlet/shared-types";
import { buildTriagePlaybook, isTriageAgent, triageAgentCommand } from "@orvlet/shared/triage-playbook";

export async function runTriageCommand(
  ctx: RunContext,
  input: { agent?: string; model?: string; version: string },
): Promise<number> {
  const agent = input.agent?.trim() || "claude";
  if (!isTriageAgent(agent)) {
    ctx.stderr.write(`Unknown agent "${agent}". Use --agent claude or --agent codex.\n`);
    return 1;
  }
  const dataRoot = process.env.ORVLET_STORAGE_DIR?.trim() || join(homedir(), ".orvlet");
  const playbook = buildTriagePlaybook({ appVersion: input.version, platform: process.platform, dataRoot });
  const { command, args } = triageAgentCommand(agent, playbook, input.model);
  ctx.stdout.write(`Starting ${command} with the Orvlet triage playbook. It will ask before it changes anything or posts anything.\n`);
  return await new Promise<number>((resolve) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.once("error", (error: NodeJS.ErrnoException) => {
      ctx.stderr.write(
        error.code === "ENOENT"
          ? `Could not find "${command}" on PATH. Install it, or paste this playbook into your agent:\n\n${playbook}\n`
          : `Could not start ${command}: ${error.message}\n`,
      );
      resolve(1);
    });
    child.once("exit", (code) => resolve(code ?? 1));
  });
}
