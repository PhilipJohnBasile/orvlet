// A source-tree stand-in for the built `orvlet` program in tests: runs `orvlet speech ...` exactly as
// the CLI does (its own SIGINT/SIGTERM handling). Usage: node --import tsx <this> speech <args>
import { runSpeechCommand } from "../../apps/orvlet-cli/packages/cli/src/speech/speech-command.ts";

const argv = process.argv.slice(2);
if (argv[0] !== "speech") {
  process.stderr.write("usage: speech <args>\n");
  process.exit(1);
}
const ctx = { argv, stdout: process.stdout, stderr: process.stderr } as unknown as Parameters<typeof runSpeechCommand>[0];
process.exitCode = await runSpeechCommand(ctx, argv.slice(1), { env: process.env, cwd: () => process.cwd() } as unknown as Parameters<typeof runSpeechCommand>[2]);
