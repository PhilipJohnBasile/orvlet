#!/usr/bin/env node
// A minimal `claude -p --input-format stream-json` for tests.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = process.env.FAKE_CLAUDE_LOG;
if (log) appendFileSync(log, `${JSON.stringify({ argv: process.argv.slice(2) })}\n`);
const record = (entry) => log && appendFileSync(log, `${JSON.stringify(entry)}\n`);
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const sessionId = process.argv[process.argv.indexOf("--session-id") + 1] ?? process.argv[process.argv.indexOf("--resume") + 1];
const waiters = new Map();
let interrupted;
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  record(m);
  if (m.type === "control_request") {
    if (m.request.subtype === "initialize") return send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { commands: [{ name: "compact", description: "Compact" }, { name: "review", description: "Review", argumentHint: "<pr>" }], fast_mode_state: process.argv.join(" ").includes('"fastMode":true') ? "on" : "off", models: [{ value: "default", displayName: "Default", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"], supportsFastMode: true, supportsAdaptiveThinking: true, supportsThinkingOff: false }, { value: "haiku", displayName: "Haiku", supportsEffort: false, supportedEffortLevels: [] }, { value: "sonnet", displayName: "Sonnet", supportsEffort: false, supportedEffortLevels: [], supportsAdaptiveThinking: true, supportsThinkingOff: true }, { value: "sonnet[1m]", displayName: "Sonnet 1M", supportsEffort: false, supportedEffortLevels: [], supportsAdaptiveThinking: true, supportsThinkingOff: true }] } } });
    if (m.request.subtype === "interrupt") { interrupted?.(); return send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } }); }
  }
  if (m.type === "control_response") { waiters.get(m.response.request_id)?.(m.response.response); return; }
  if (m.type === "user") void turn(m);
});
async function turn(m) {
  const text = m.message.content.map((b) => b.text ?? "").join(" ");
  if (text.includes("crash")) { process.stderr.write("fatal: claude broke\n"); process.exit(3); }
  send({ type: "system", subtype: "init", session_id: sessionId });
  if (text.includes("hang")) {
    send({ type: "assistant", message: { id: "a1", role: "assistant", content: [{ type: "tool_use", id: "t9", name: "Bash", input: { command: "sleep 100" } }] } });
    await new Promise((resolve) => { interrupted = resolve; });
    return send({ type: "result", subtype: "error_during_execution", is_error: true, result: "interrupted", session_id: sessionId });
  }
  if (text.includes("permission")) {
    const requestId = "perm-1";
    send({ type: "control_request", request_id: requestId, request: { subtype: "can_use_tool", tool_name: "Edit", tool_use_id: "t1", input: { file_path: "/tmp/n.txt", old_string: "a", new_string: "b" } } });
    const answer = await new Promise((resolve) => waiters.set(requestId, resolve));
    send({ type: "assistant", message: { id: "a2", role: "assistant", content: [{ type: "text", text: `behavior ${answer.behavior}` }] } });
    return send({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: sessionId, usage: { input_tokens: 5, output_tokens: 2 } });
  }
  if (text.includes("limit")) return send({ type: "result", subtype: "error_during_execution", is_error: true, result: "You have hit your usage limit. It resets at 5pm.", session_id: sessionId });
  send({ type: "stream_event", event: { type: "message_start", message: { id: "a3" } } });
  send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Hmm" } } });
  send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello " } } });
  send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "world." } } });
  send({ type: "assistant", message: { id: "a3", role: "assistant", content: [{ type: "text", text: "Hello world." }, { type: "tool_use", id: "t2", name: "Bash", input: { command: "ls" } }] } });
  send({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "a.txt", is_error: false }] } });
  send({ type: "result", subtype: "success", is_error: false, result: "Hello world.", session_id: sessionId, usage: { input_tokens: 10, output_tokens: 4 } });
}
