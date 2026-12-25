// `orvlet research` (specs/qualitative-research-coding.md): structured qualitative research coding
// and dataset reconciliation on this Mac. Both subcommands take their own flags, like `eval` and
// `improve` do; usage errors exit 2.
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "../cli-types.js";
import { CLI_VERSION } from "../cli-version.js";
import {
  RESEARCH_CODING_USAGE,
  parseResearchCodingArgs,
  runResearchCodingCommand,
} from "./research-coding-run.js";
import {
  RESEARCH_RECONCILE_USAGE,
  parseResearchReconcileArgs,
  runResearchReconcileCommand,
} from "./research-reconcile-run.js";

const USAGE = `Usage: orvlet research <code|reconcile> [options]

Structured qualitative research coding and dataset reconciliation
(specs/qualitative-research-coding.md). Everything stays on this Mac.

${RESEARCH_CODING_USAGE}

${RESEARCH_RECONCILE_USAGE}`;

const EXIT_USAGE = 2;

export async function runResearchCommand(
  ctx: RunContext,
  argv: readonly string[],
  deps: RunDependencies,
): Promise<number> {
  const [subcommand, ...rest] = argv;
  try {
    if (subcommand === "code") return await runResearchCodingCommand(ctx, parseResearchCodingArgs(rest), deps, CLI_VERSION);
    if (subcommand === "reconcile") {
      return await runResearchReconcileCommand(ctx, parseResearchReconcileArgs(rest), deps, CLI_VERSION);
    }
  } catch (error) {
    ctx.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  if (subcommand === "--help" || subcommand === "-h" || subcommand === undefined) {
    ctx.stdout.write(`${USAGE}\n`);
    return 0;
  }
  ctx.stderr.write(`Unknown research subcommand: ${subcommand ?? "(none)"}\n\n${USAGE}\n`);
  return EXIT_USAGE;
}
