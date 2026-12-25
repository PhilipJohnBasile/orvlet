// A real ACP agent process for the handoff-checkpoint test (handoff-checkpoint-row2651.test.ts):
// the test talks to it over stdio and kills it with SIGKILL in the middle of a long turn.
import { runOrvletAcpAgent } from "../../src/acp/entrypoint.ts";

await runOrvletAcpAgent({
  env: process.env,
  input: process.stdin,
  output: process.stdout,
  stderr: process.stderr,
  version: "test",
});
