// Synthetic ACP peer only: asks through the recorded `_x.ai/ask_user_question` extension shape.
// All state and wire receipts live under the test's temporary home.
import { appendFile } from "node:fs/promises";
import { createInterface } from "node:readline";
const [logPath, behavior = "wrapped"] = process.argv.slice(2);
const sessionId = "xai-native-session";
const pending = new Map();
let answer;
let loaded = false;
const send = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
const update = (text) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
const questionParams = {
  sessionId,
  toolCallId: "ask-user-question-tool-call-1",
  mode: "plan",
  questions: [
    { id: "approach", question: "Which approach should the plan take?", multiSelect: null, options: [
      { label: "Strict schemas (Recommended)", description: "Favor precise contracts and validation." },
      { label: "UI flexibility", description: "Favor looser fixture shapes." },
    ] },
    { question: "Which checks should run?", multiSelect: true, options: [{ label: "Types" }, { label: "Lint" }, { label: "Tests" }] },
    { question: "Anything else?", options: [] },
  ],
};
const ask = async () => {
  const id = `xai-question-${process.pid}`;
  const response = new Promise((resolve) => pending.set(id, resolve));
  if (behavior === "bare") send({ id, method: "x.ai/ask_user_question", params: questionParams });
  else send({ id, method: "_x.ai/ask_user_question", params: { method: "x.ai/ask_user_question", params: questionParams } });
  answer = await response;
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  void appendFile(logPath, `${JSON.stringify({ pid: process.pid, ...message })}\n`).then(async () => {
    if (!message.method) { pending.get(message.id)?.(message); pending.delete(message.id); return; }
    const { id, method } = message;
    if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    else if (method === "session/new") send({ id, result: { sessionId } });
    else if (method === "session/load") {
      loaded = true;
      await ask();
      send({ id, result: {} });
    } else if (method === "session/prompt") {
      if (!loaded) await ask();
      update(`outcome:${answer?.result?.outcome ?? "error"};answers:${JSON.stringify(answer?.result?.answers ?? null)};notes:${answer?.result?.annotations?.["Anything else?"]?.notes ?? "-"}`);
      send({ id, result: { stopReason: "end_turn" } });
    }
  }).catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
});
