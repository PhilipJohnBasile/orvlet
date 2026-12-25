// A source-tree stand-in for the built `orvlet` program in tests: runs `orvlet video ...` exactly as
// the light command does (SIGINT/SIGTERM abort the command). Usage: node --import tsx <this> video <args>
import { runVideoCommand } from "../../apps/orvlet-cli/packages/cli/src/video-command.ts";

const argv = process.argv.slice(2);
if (argv[0] !== "video") {
  process.stderr.write("usage: video <args>\n");
  process.exit(1);
}
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());
process.exitCode = await runVideoCommand({ argv: argv.slice(1), stdout: process.stdout, stderr: process.stderr, env: process.env, cwd: process.cwd(), signal: controller.signal });
