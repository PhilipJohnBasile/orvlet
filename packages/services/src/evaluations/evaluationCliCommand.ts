// Derives the `orvlet` CLI invocation for evaluations and the security hook from the agent command the Host already
// resolves (specs/evaluations.md): the same executable and entry, without the protocol-server args.
import type { OrvletAgentCommand } from "#src/orvlet-agent/orvletAgentProcessManager.js";
import type { EvaluationCliCommand } from "./evaluationService.js";

const PROTOCOL_SUBCOMMANDS = new Set(["app-server", "agent-server"]);

export function deriveEvaluationCliCommand(agent: OrvletAgentCommand | null): EvaluationCliCommand {
  if (!agent) throw new Error("The Orvlet agent command is not configured on this host.");
  const args = agent.args ?? [];
  const index = args.findIndex((arg) => PROTOCOL_SUBCOMMANDS.has(arg));
  if (index < 0) {
    throw new Error("This needs the bundled orvlet CLI; a custom agent command cannot run it.");
  }
  return {
    file: agent.command,
    args: args.slice(0, index),
    ...(agent.env ? { env: agent.env } : {}),
  };
}
