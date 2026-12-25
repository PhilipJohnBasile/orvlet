// Synthetic ACP peer only. All state and wire receipts live under the test's temporary home.
import { appendFile } from "node:fs/promises";
import { createInterface } from "node:readline";
const [logPath, behavior = "reissue"] = process.argv.slice(2);
const sessionId = behavior === "no-load" ? `new-session-${process.pid}` : "native-session-retained";
const pending = new Map();
let answer;
let loaded = false;
const send = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
const update = (text) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
const question = async (phase) => {
  const id = `question-${process.pid}`;
  const url = behavior === "url";
  const response = new Promise((resolve) => pending.set(id, resolve));
  send({ id, method: "elicitation/create", params: {
    sessionId: behavior === "wrong-session" ? "wrong" : sessionId,
    ...(behavior === "request-scope" ? { requestId: "outside-session" } : {}),
    toolCallId: behavior === "bad-tool" ? {} : "tool-retained", message: phase === "load" ? "Reissued wording" : "Original wording",
    ...(url ? { mode: "url", url: "https://example.com/consent", elicitationId: "access-retained" } :
      { mode: behavior === "unknown-mode" ? "_unknown" : "form", requestedSchema: { type: "object", properties: { strategy: { type: "string" } }, required: ["strategy"] } }),
  } });
  answer = await response;
};
const permission = async () => {
  const id = `permission-${process.pid}`;
  const result = new Promise((resolve) => pending.set(id, resolve));
  send({ id, method: "session/request_permission", params: { sessionId,
    toolCall: { toolCallId: "edit-after-answer", title: "Write after answering", kind: "edit", status: "pending", rawInput: { path: "synthetic.txt" } },
    options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
  } });
  return result;
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  void appendFile(logPath, `${JSON.stringify({ pid: process.pid, ...message })}\n`).then(async () => {
    if (!message.method) { pending.get(message.id)?.(message); pending.delete(message.id); return; }
    const { id, method } = message;
    if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: behavior !== "no-load" } } });
    else if (method === "session/new") send({ id, result: { sessionId } });
    else if (method === "session/load") {
      loaded = true;
      if (behavior !== "no-reissue") await question("load");
      send({ id, result: {} });
    } else if (method === "session/prompt") {
      if (!loaded) await question("prompt");
      if (answer?.result?.action === "accept") {
        const approval = await permission();
        update(`answer:${answer.result.content?.strategy ?? "consent"};permission:${approval.result?.outcome?.optionId ?? "cancelled"}`);
      } else update("Provider did not reissue an answerable question.");
      send({ id, result: { stopReason: "end_turn" } });
    }
  }).catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
});
