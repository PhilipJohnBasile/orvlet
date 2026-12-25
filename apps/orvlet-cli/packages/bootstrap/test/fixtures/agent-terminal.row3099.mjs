// Synthetic ACP agent for row 3099: logs the client capabilities from `initialize`; a prompt containing TERM asks the client to run
// `echo hello-from-orvlet` through terminal/create, waits for its exit, reads the output and says it. Without the terminal capability
// (or when the client refuses) it says term-unavailable.
import { appendFile } from "node:fs/promises";
import { createInterface } from "node:readline";
const [logPath] = process.argv.slice(2);
const sessionId = "terminal-session";
const pending = new Map();
let counter = 0;
const send = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
const say = (text) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
const ask = (method, params) => new Promise((resolve) => { const id = `req-${process.pid}-${++counter}`; pending.set(id, resolve); send({ id, method, params }); });

async function terminalTurn(id) {
  const created = await ask("terminal/create", { sessionId, command: "echo", args: ["hello-from-orvlet"] });
  if (created.error) { say(`term-unavailable:${created.error.code}`); }
  else {
    const terminalId = created.result.terminalId;
    const exit = await ask("terminal/wait_for_exit", { sessionId, terminalId });
    const output = await ask("terminal/output", { sessionId, terminalId });
    say(`term:${String(output.result?.output ?? "").trim()}:exit${exit.result?.exitCode}`);
    await ask("terminal/release", { sessionId, terminalId });
  }
  send({ id, result: { stopReason: "end_turn" } });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  void appendFile(logPath, `${JSON.stringify({ pid: process.pid, ...message })}\n`).catch(() => undefined);
  if (!message.method) { pending.get(message.id)?.(message); pending.delete(message.id); return; }
  const { id, method, params } = message;
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === "session/new") send({ id, result: { sessionId } });
  else if (method === "session/prompt") {
    const text = (params.prompt ?? []).map((block) => block.text ?? "").join(" ");
    if (/TERM/u.test(text)) void terminalTurn(id);
    else { say("plain"); send({ id, result: { stopReason: "end_turn" } }); }
  }
});
