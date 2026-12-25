// Synthetic agent peer for row 3098 (ACP and Claude stream-json shapes). Logs every wire message to a
// file under the test's temporary home. The prompt text picks the tool kind that asks for approval.
import { appendFile } from "node:fs/promises";
import { createInterface } from "node:readline";
const [logPath, flavor = "acp"] = process.argv.slice(2);
const sessionId = "approvals-session";
const pending = new Map();
let counter = 0;
const send = (value) => process.stdout.write(`${JSON.stringify(flavor === "acp" ? { jsonrpc: "2.0", ...value } : value)}\n`);
const kindOf = (text) => (/KIND-READ/u.test(text) ? "read" : /KIND-EDIT/u.test(text) ? "edit" : "execute");
const toolName = { read: "Read", edit: "Edit", execute: "Bash" };
const input = { read: { file_path: "a.txt" }, edit: { file_path: "a.txt", old_string: "a", new_string: "b" }, execute: { command: "echo hi" } };
const say = (text) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });

async function askAcp(id, text) {
  const kind = kindOf(text);
  const requestId = `perm-${process.pid}-${++counter}`;
  const reply = new Promise((resolve) => pending.set(requestId, resolve));
  send({ id: requestId, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: `tc-${counter}`, title: `${toolName[kind]} a.txt`, kind, status: "pending" }, options: [
    { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
    { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
    { optionId: "reject-once", name: "Reject", kind: "reject_once" },
  ] } });
  const answer = await reply;
  say(`chose:${answer.result?.outcome?.optionId ?? answer.result?.outcome?.outcome}`);
  send({ id, result: { stopReason: "end_turn" } });
}

async function askClaude(text) {
  const kind = kindOf(text);
  const requestId = `perm-${process.pid}-${++counter}`;
  const reply = new Promise((resolve) => pending.set(requestId, resolve));
  send({ type: "control_request", request_id: requestId, request: { subtype: "can_use_tool", tool_use_id: `tu-${counter}`, tool_name: toolName[kind], input: input[kind] } });
  const answer = await reply;
  const body = answer.response?.response ?? {};
  send({ type: "assistant", message: { id: `m-${counter}`, role: "assistant", content: [{ type: "text", text: `claude:${body.behavior}:${body.message ?? ""}` }] } });
  send({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: sessionId });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  void appendFile(logPath, `${JSON.stringify({ pid: process.pid, ...message })}\n`).then(async () => {
    if (flavor === "claude") {
      if (message.type === "control_response") { const id = message.response?.request_id; pending.get(id)?.(message); pending.delete(id); return; }
      if (message.type === "control_request" && message.request?.subtype === "initialize") {
        send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { commands: [], models: [] } } });
      } else if (message.type === "user") {
        const content = message.message?.content;
        await askClaude(Array.isArray(content) ? content.map((block) => block.text ?? "").join(" ") : String(content));
      }
      return;
    }
    if (!message.method) { pending.get(message.id)?.(message); pending.delete(message.id); return; }
    const { id, method, params } = message;
    if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
    else if (method === "session/new") send({ id, result: { sessionId } });
    else if (method === "session/prompt") await askAcp(id, (params.prompt ?? []).map((block) => block.text ?? "").join(" "));
  }).catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
});
