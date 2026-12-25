import { CLI_VERSION } from "./cli-version.js";
import { runCompletionCommand, type CompletionCommandContext } from "./completion-command.js";
import { formatCliHelp } from "./help.js";

type FastPathOutput = CompletionCommandContext["stdout"];

/**
 * Invocations answered before the agent bundle initializes any module
 * (specs/cli-startup-performance.md): exactly `--version`/`-v`, exactly `--help`/`-h`, and
 * `completion …`. scripts/build.mjs bundles this file on its own and runs it from the bundle banner,
 * so these print the same text and exit code as the full command router without evaluating the
 * runtime, provider, storage or schema modules. Every other invocation returns `undefined` and runs
 * the full CLI unchanged.
 */
export function runCliFastPath(
  argv: readonly string[],
  stdout: FastPathOutput,
  stderr: FastPathOutput,
): number | undefined {
  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-v")) {
    stdout.write(`orvlet ${CLI_VERSION}\n`);
    return 0;
  }
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    stdout.write(formatCliHelp(CLI_VERSION));
    return 0;
  }
  if (argv[0] === "completion") {
    return runCompletionCommand({ argv: argv.slice(1), stdout, stderr });
  }
  return undefined;
}
