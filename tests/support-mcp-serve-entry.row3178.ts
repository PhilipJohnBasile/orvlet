// Entry the row 3178 real-agent run bundles into one file, so the agent starts the scoped history server in about half a
// second instead of paying the TypeScript loader's start-up (an agent that builds its tool list at the first prompt would
// otherwise miss the tool). It is the same `orvlet mcp serve` command the packaged CLI runs.
import { runMcpServeCommand } from "../apps/orvlet-cli/packages/cli/src/mcp-serve/command.ts";

void runMcpServeCommand({
  argv: process.argv.slice(3),
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  env: process.env,
  version: "row3178",
}).then((code) => {
  process.exitCode = code;
});
