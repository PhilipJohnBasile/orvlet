#!/usr/bin/env node
// A minimal `pi --mode rpc` for tests. It also loads the permission extension passed with -e, so the
// extension's confirm-dialog contract with the host is exercised.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const log = process.env.FAKE_PI_LOG;
const record = (e) => log && appendFileSync(log, `${JSON.stringify(e)}\n`);
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const argv = process.argv.slice(2);
record({ argv, cwd: process.cwd() });
const sessionId = argv[argv.indexOf("--session-id") + 1];
const extPath = argv[argv.indexOf("-e") + 1];
const hooks = [];
const dialogs = new Map();
if (extPath) (await import(pathToFileURL(extPath).href)).default({ on: (name, fn) => hooks.push([name, fn]) });
const ask = (method, fields) => new Promise((resolve) => { const id = `ui-${dialogs.size + 1}`; dialogs.set(id, resolve); send({ type: "extension_ui_request", id, method, ...fields }); });
const ctx = { ui: { confirm: async (title, message) => (await ask("confirm", { title, message })).confirmed === true } };
const approved = argv.includes("--approve");
const model = (id, levels) => ({ id, name: id.toUpperCase(), provider: "acme", reasoning: levels.length > 0, thinkingLevelMap: Object.fromEntries(levels.map((l) => [l, l])) });
const MODELS = [model("fast-1", []), model("deep-2", ["low", "medium", "high"])];
let currentModel = MODELS[1];
let thinking = "medium";
let abort;
let buf = "";
process.stdin.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) void handle(JSON.parse(line)); } });
async function handle(m) {
  record(m);
  if (m.type === "extension_ui_response") { dialogs.get(m.id)?.(m); return; }
  if (m.type === "get_state") return send({ id: m.id, type: "response", command: "get_state", success: true, data: { sessionId, isStreaming: false, model: currentModel, thinkingLevel: thinking } });
  if (m.type === "get_available_models") return send({ id: m.id, type: "response", command: "get_available_models", success: true, data: { models: MODELS } });
  if (m.type === "get_commands") return send({ id: m.id, type: "response", command: "get_commands", success: true, data: { commands: [{ name: "mcp", description: "Manage MCP servers", source: "extension" }, { name: "skill:review", description: "Review a diff", source: "skill", sourceInfo: { scope: "user" } }, ...(approved ? [{ name: "skill:local", description: "Project skill", source: "skill", sourceInfo: { scope: "project" } }] : [])] } });
  if (m.type === "set_model") { const next = MODELS.find((x) => x.id === m.modelId); if (!next) return send({ id: m.id, type: "response", command: "set_model", success: false, error: "Unknown model" }); currentModel = next; return send({ id: m.id, type: "response", command: "set_model", success: true, data: next }); }
  if (m.type === "set_thinking_level") { thinking = m.level; return send({ id: m.id, type: "response", command: "set_thinking_level", success: true }); }
  if (m.type === "abort") { abort?.(); return send({ id: m.id, type: "response", command: "abort", success: true }); }
  if (m.type !== "prompt") return;
  send({ id: m.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
  const text = m.message;
  if (text.includes("crash")) { process.stderr.write("fatal: pi broke\n"); process.exit(3); }
  send({ type: "agent_start" });
  if (text.includes("hang")) {
    send({ type: "tool_execution_start", toolCallId: "b1", toolName: "bash", args: { command: "sleep 100" } });
    await new Promise((r) => { abort = r; });
    return send({ type: "agent_settled", aborted: true });
  }
  if (text.includes("fail")) {
    send({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "rate limit exceeded" } });
    return send({ type: "agent_settled", aborted: false });
  }
  if (text.includes("dialogs")) {
    const picked = await ask("select", { title: "Pick one", options: ["red", "blue"] });
    const typed = await ask("input", { title: "Name it", placeholder: "name" });
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `picked ${picked.value ?? "none"}, typed ${typed.cancelled ? "cancelled" : typed.value}` } });
    return send({ type: "agent_settled", aborted: false });
  }
  if (text.startsWith("/skill:")) {
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `skill ran: ${text}` } });
    return send({ type: "agent_settled", aborted: false });
  }
  if (text.includes("permission")) {
    let allowed = true;
    for (const [name, fn] of hooks) if (name === "tool_call") { const r = await fn({ toolName: "bash", input: { command: "rm -rf build" } }, ctx); if (r?.block) allowed = false; }
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: allowed ? "ran" : "blocked" } });
    return send({ type: "agent_settled", aborted: false });
  }
  if (text.includes("read")) {
    let blocked = false;
    for (const [name, fn] of hooks) if (name === "tool_call") { const r = await fn({ toolName: "read", input: { path: "a.txt" } }, ctx); if (r?.block) blocked = true; }
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: blocked ? "read blocked" : "read ran without asking" } });
    return send({ type: "agent_settled", aborted: false });
  }
  send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Hmm" } });
  send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hello " } });
  send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "world." } });
  send({ type: "tool_execution_start", toolCallId: "t1", toolName: "write", args: { path: "/tmp/a.txt", content: "hi" } });
  send({ type: "tool_execution_end", toolCallId: "t1", toolName: "write", result: { content: [{ type: "text", text: "ok" }] }, isError: false });
  send({ type: "agent_end" });
  send({ type: "agent_settled", aborted: false });
}
