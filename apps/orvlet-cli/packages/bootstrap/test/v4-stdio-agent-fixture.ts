// A real Orvlet protocol agent on this process's stdio, for tests that must kill the agent process
// (for example to check what a restart shows for a turn that was running, specs/stop.md).
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";

await runOrvletProtocolAgent({
  cwd: process.cwd(),
  env: process.env,
  input: process.stdin,
  output: process.stdout,
  presentationSurface: "desktop",
  version: "test",
});
