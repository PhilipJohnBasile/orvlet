#!/usr/bin/env node
// A minimal `codex app-server` for tests: JSON-RPC lines without the "jsonrpc" field, like the real one.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = process.env.FAKE_CODEX_LOG;
const record = (entry) => log && appendFileSync(log, `${JSON.stringify(entry)}\n`);
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const pending = new Map();
let nextId = 5000;
const request = (method, params) => new Promise((resolve) => { const id = nextId++; pending.set(id, resolve); send({ id, method, params }); });
let threads = 0;
let turns = 0;
let interrupt;
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  record(m);
  if (m.method === undefined && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  void handle(m);
});
async function handle(m) {
  const { id, method, params } = m;
  if (method === "initialize") return send({ id, result: { userAgent: "fake/0", codexHome: "/tmp/x", platformFamily: "unix", platformOs: "macos" } });
  if (method === "initialized") return;
  if (method === "model/list") return send({ id, result: { data: [
    { id: "gpt-a", model: "gpt-a", displayName: "GPT A", hidden: false, isDefault: true, defaultReasoningEffort: "medium", serviceTiers: [{ id: "priority", name: "Fast", description: "2x speed" }], supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }] },
    { id: "gpt-b", model: "gpt-b", displayName: "GPT B (no effort)", hidden: false, supportedReasoningEfforts: [] },
    { id: "gpt-hidden", model: "gpt-hidden", displayName: "Hidden", hidden: true, supportedReasoningEfforts: [] },
  ] } });
  if (method === "thread/start") { threads += 1; return send({ id, result: { thread: { id: `thr-${threads}` } } }); }
  if (method === "thread/resume") {
    if (params.threadId === "gone") return send({ id, error: { code: -32600, message: "no rollout found" } });
    return send({ id, result: { thread: { id: params.threadId } } });
  }
  if (method === "turn/interrupt") { interrupt?.(); return send({ id, result: {} }); }
  if (method === "turn/start") {
    turns += 1;
    const turnId = `turn-${turns}`;
    send({ id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
    const threadId = params.threadId;
    const text = params.input.map((b) => b.text ?? "").join(" ");
    const note = (method, p) => send({ method, params: { threadId, turnId, ...p } });
    if (text.includes("crash")) { process.stderr.write("fatal: codex broke\n"); process.exit(3); }
    if (text.includes("hang")) {
      note("item/started", { item: { id: "c1", type: "commandExecution", command: "sleep 100", cwd: "/tmp", status: "inProgress" } });
      await new Promise((resolve) => { interrupt = resolve; });
      return send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "interrupted", items: [] } } });
    }
    if (text.includes("fail")) return send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", items: [], error: { message: "usage limit reached" } } } });
    if (text.includes("permission")) {
      const a = await request("item/commandExecution/requestApproval", { threadId, turnId, itemId: "c2", command: "rm -rf build", cwd: "/tmp", startedAtMs: 1 });
      const verdict = a.result?.decision;
      note("item/agentMessage/delta", { itemId: "m1", delta: `verdict ${verdict}` });
      return send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: verdict === "cancel" ? "interrupted" : "completed", items: [] } } });
    }
    note("item/reasoning/summaryTextDelta", { itemId: "r1", delta: "Thinking", summaryIndex: 0 });
    note("turn/plan/updated", { plan: [{ step: "Write file", status: "inProgress" }] });
    note("item/started", { item: { id: "f1", type: "fileChange", status: "inProgress", changes: [{ path: "/tmp/a.txt", kind: { type: "add" }, diff: "hello\n" }] } });
    note("item/completed", { item: { id: "f1", type: "fileChange", status: "completed", changes: [{ path: "/tmp/a.txt", kind: { type: "add" }, diff: "hello\n" }] } });
    note("item/agentMessage/delta", { itemId: "m1", delta: "Hello " });
    note("item/agentMessage/delta", { itemId: "m1", delta: "world." });
    send({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: { total: { totalTokens: 1200, inputTokens: 1000, outputTokens: 200, cachedInputTokens: 0, reasoningOutputTokens: 0 }, last: {}, modelContextWindow: 200000 } } });
    return send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
  }
  if (id !== undefined) send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
}
