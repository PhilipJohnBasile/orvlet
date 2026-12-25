// Runs a command with its stdio passed through and every line logged: node wire-tee.mjs <log.jsonl> <command> [args...]
// Lines to the agent are logged as {dir:"to"}, lines from it as {dir:"from"} (the agent's own words, not Orvlet's state).
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
const [log, command, ...args] = process.argv.slice(2);
const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
const tee = (dir, stream, sink) => { let buf = ""; stream.on("data", (d) => { sink.write(d); buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { appendFileSync(log, `${JSON.stringify({ dir, at: Date.now(), line: buf.slice(0, i) })}\n`); buf = buf.slice(i + 1); } }); };
tee("to", process.stdin, child.stdin);
tee("from", child.stdout, process.stdout);
process.stdin.on("end", () => child.stdin.end());
child.on("exit", (code) => process.exit(code ?? 0));
