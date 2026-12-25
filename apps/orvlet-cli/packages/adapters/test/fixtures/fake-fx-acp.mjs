#!/usr/bin/env node
// An fx-shaped ACP agent for row 3112 tests (specs/external-agents.md, "fx (row 3112)").
// The configOptions, mode ids and effort values mirror the real fx 0.0.16 `session/new` answer
// captured in the row 3112 receipt, trimmed to a few models. In `ask` mode the peer asks through
// `session/request_permission` before its edit (fx's supervised behaviour); in `auto` it does not ask.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = process.env.FAKE_FX_LOG;
const record = (entry) => {
  if (log) appendFileSync(log, `${JSON.stringify(entry)}\n`);
};
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const pending = new Map();
let nextId = 1000;
const request = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    send({ id, method, params });
  });
const update = (sessionId, value) => send({ method: "session/update", params: { sessionId, update: value } });
const state = { provider: "gateway", model: "anthropic/claude-sonnet-5", mode: "ask", effort: "auto" };
const configOptions = () => [
  { id: "provider", name: "Provider", category: "model", type: "select", currentValue: state.provider, options: [{ value: "gateway", name: "Vercel AI Gateway" }, { value: "codex", name: "Codex subscription" }, { value: "grok", name: "Grok subscription" }] },
  { id: "model", name: "Model", category: "model", type: "select", currentValue: state.model, options: [{ value: "anthropic/claude-sonnet-5", name: "anthropic/claude-sonnet-5" }, { value: "openai/gpt-5.5", name: "openai/gpt-5.5" }, { value: "spacexai/grok-4.7", name: "spacexai/grok-4.7" }] },
  { id: "mode", name: "Session Mode", category: "mode", type: "select", currentValue: state.mode, options: [{ value: "auto", name: "Auto" }, { value: "ask", name: "Ask" }, { value: "full-access", name: "Full access" }] },
  { id: "effort", name: "Reasoning Effort", category: "thought_level", type: "select", currentValue: state.effort, options: [{ value: "auto", name: "Auto" }, { value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }, { value: "xhigh", name: "Xhigh" }] },
];

// Without a gateway key the real fx refuses the session with its sign-in message.
const signedOut = !process.env.AI_GATEWAY_API_KEY;

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  record(message);
  if (message.method === undefined && pending.has(message.id)) {
    pending.get(message.id)(message);
    pending.delete(message.id);
    return;
  }
  void handle(message);
});

async function handle(message) {
  const { id, method, params } = message;
  if (method === "initialize") {
    return send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fx", title: "fx", version: "0.0.16" },
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true, embeddedContext: true }, sessionCapabilities: { list: {}, resume: {}, close: {} }, _meta: { fx: { steering: true } } },
        authMethods: [],
      },
    });
  }
  if (method === "session/new" || method === "session/load") {
    if (signedOut) {
      return send({ id, error: { code: -32600, message: "fx needs access to Vercel AI Gateway. Run fx login to sign in, fx setup to use your own key." } });
    }
    const sessionId = method === "session/load" ? params.sessionId : "fx-session-1";
    send({ id, result: { sessionId, configOptions: configOptions() } });
    update(sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "review", description: "Review the diff" },
        { name: "$deploy", description: "Deploy skill", input: { hint: "environment" } },
      ],
    });
    return;
  }
  if (method === "session/set_config_option") {
    if (params.configId in state) state[params.configId] = params.value;
    return send({ id, result: { configOptions: configOptions() } });
  }
  if (method === "session/cancel") return;
  if (method !== "session/prompt") return;
  const sessionId = params.sessionId;
  // A sub-agent the parent delegates to, reported as a task tool (row 3103 child record).
  update(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "fx-child-1",
    title: "Agent",
    kind: "task",
    status: "in_progress",
    rawInput: { subagent_type: "Explorer", description: "Find the greeting", prompt: "Find where the greeting is built." },
  });
  update(sessionId, {
    sessionUpdate: "tool_call_update",
    toolCallId: "fx-child-1",
    status: "completed",
    rawOutput: { agentId: "fx-child-1", result: "The greeting is built in src/greet.ts." },
  });
  // The edit: fx asks first in `ask` mode, and only then.
  update(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "fx-edit-1",
    title: "Edit greet.txt",
    kind: "edit",
    status: "pending",
    content: [{ type: "diff", path: "/workspace/greet.txt", oldText: "hi\n", newText: "hello\n" }],
  });
  let verdict = "not-asked";
  if (state.mode === "ask") {
    const answer = await request("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "fx-edit-1" },
      options: [
        { optionId: "yes-once", name: "Once", kind: "allow_once" },
        { optionId: "no", name: "No", kind: "reject_once" },
      ],
    });
    const outcome = answer.result?.outcome;
    verdict = outcome?.outcome === "selected" ? outcome.optionId : "cancelled";
  }
  const allowed = verdict === "yes-once" || verdict === "not-asked";
  update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "fx-edit-1", status: allowed ? "completed" : "failed" });
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `fx done mode=${state.mode} verdict=${verdict} model=${state.model} effort=${state.effort}` } });
  send({ id, result: { stopReason: "end_turn" } });
}
