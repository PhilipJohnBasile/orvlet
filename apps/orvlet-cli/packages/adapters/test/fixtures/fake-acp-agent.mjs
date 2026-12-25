#!/usr/bin/env node
// A minimal ACP v1 agent for tests (specs/external-agents.md). The prompt text picks a scenario.
// Every message it receives is appended to $FAKE_ACP_LOG (one JSON line each) when set.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";

const log = process.env.FAKE_ACP_LOG;
const record = (entry) => {
  if (log) appendFileSync(log, `${JSON.stringify(entry)}\n`);
};
// Row 3104: FAKE_ACP_ECHO_ENV names environment variables whose values are logged once at start (an echo-env agent).
if (process.env.FAKE_ACP_ECHO_ENV) record({ method: "env-echo", values: Object.fromEntries(process.env.FAKE_ACP_ECHO_ENV.split(",").map((name) => [name, process.env[name] ?? null])) });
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
const cancelWaiters = new Map();
const configState = { model: "smart", effort: "high" };
const legacy = { mode: "build", model: "m1" };
const configOptions = () => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: configState.model, options: [{ value: "smart", name: "Smart" }, { value: "fast", name: "Fast" }] },
  { id: "effort", name: "Reasoning effort", category: "thought_level", type: "select", currentValue: configState.effort, options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
];
const optionsResult = () =>
  process.env.FAKE_ACP_LEGACY === "1"
    ? { models: { currentModelId: legacy.model, availableModels: [{ modelId: "m1", name: "Model 1" }, { modelId: "m2", name: "Model 2" }] }, modes: { currentModeId: legacy.mode, availableModes: [{ id: "build", name: "Build" }, { id: "plan", name: "Plan" }] } }
    : { configOptions: configOptions() };
let sessionCounter = 0;
let sessionMcpServers = [];

if (process.env.FAKE_ACP_SILENT === "1") {
  // Reads input but never answers (initialize timeout).
  createInterface({ input: process.stdin }).on("line", (line) => record(JSON.parse(line)));
} else {
  createInterface({ input: process.stdin }).on("line", (line) => {
    const message = JSON.parse(line);
    record(message);
    if (message.method === undefined && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
      return;
    }
    if (message.method === "session/cancel") {
      cancelWaiters.get(message.params.sessionId)?.();
      return;
    }
    void handle(message);
  });
}

async function handle(message) {
  const { id, method, params } = message;
  switch (method) {
    case "initialize":
      if (process.env.FAKE_ACP_VERSION) {
        send({ id, result: { protocolVersion: Number(process.env.FAKE_ACP_VERSION) } });
        return;
      }
      send({
        id,
        result: {
          protocolVersion: Number(process.env.FAKE_ACP_PROTOCOL ?? 1),
          agentCapabilities: {
            loadSession: process.env.FAKE_ACP_NO_LOAD !== "1",
            promptCapabilities: { image: false },
            ...(process.env.FAKE_ACP_SESSIONS === "1" ? { sessionCapabilities: { list: {}, fork: {} } } : {}),
          },
          authMethods: [{ id: "login", name: "Log in" }],
          agentInfo: { name: "fake-acp", version: "1.0.0" },
        },
      });
      return;
    case "session/new":
      sessionMcpServers = Array.isArray(params?.mcpServers) ? params.mcpServers : [];
      if (process.env.FAKE_ACP_AUTH === "1") {
        send({ id, error: { code: -32000, message: "Authentication required" } });
        return;
      }
      sessionCounter += 1;
      if (process.env.FAKE_ACP_SETUP_COMMANDS === "1") {
        // A real ACP agent may announce setup commands before its session/new result.
        update(`fake-session-${sessionCounter}`, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "setup", description: "Setup command", input: { hint: "target" } }, { name: "$setup-skill", description: "Setup skill" }] });
        update("other-session", { sessionUpdate: "available_commands_update", availableCommands: [{ name: "foreign", description: "Foreign command" }] });
      }
      send({ id, result: { sessionId: `fake-session-${sessionCounter}`, ...(process.env.FAKE_ACP_OPTIONS === "1" ? optionsResult() : {}) } });
      if (process.env.FAKE_ACP_SETUP_COMMANDS === "1")
        update("other-session", { sessionUpdate: "available_commands_update", availableCommands: [{ name: "foreign-late", description: "Foreign late command" }] });
      if (process.env.FAKE_ACP_OPTIONS === "1")
        update(`fake-session-${sessionCounter}`, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "review", description: "Review the diff" }, { name: "$deploy", description: "Deploy skill", input: { hint: "environment" } }] });
      return;
    case "session/set_config_option":
      configState[params.configId] = params.value;
      send({ id, result: { configOptions: configOptions() } });
      // An agent may change another option in response, and says so.
      if (params.configId === "model" && params.value === "fast") {
        configState.effort = "low";
        update(params.sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions() });
      }
      return;
    case "authenticate":
      if (params.methodId === "login" && process.env.FAKE_ACP_AUTH_FAIL !== "1") {
        if (process.env.FAKE_ACP_AUTH_SLOW === "1") await new Promise((resolve) => setTimeout(resolve, 60_000));
        send({ id, result: {} });
      } else send({ id, error: { code: -32000, message: "Sign-in failed: the code expired" } });
      return;
    case "session/list":
      if (params.cursor === "p2") send({ id, result: { sessions: [{ sessionId: "native-3", cwd: params.cwd, title: "Third" }] } });
      else send({ id, result: { sessions: [{ sessionId: "native-1", cwd: params.cwd, title: "First chat", updatedAt: "2026-11-01T10:00:00Z" }, { sessionId: "native-2", cwd: params.cwd }, { nope: true }], nextCursor: "p2" } });
      return;
    case "session/fork":
      send({ id, result: { sessionId: `${params.sessionId}-fork` } });
      return;
    case "session/set_mode":
      legacy.mode = params.modeId;
      send({ id, result: {} });
      return;
    case "session/set_model":
      legacy.model = params.modelId;
      send({ id, result: {} });
      return;
    case "session/load":
      if (process.env.FAKE_ACP_LOAD_COMMANDS === "1") {
        update(params.sessionId, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "$loaded", description: "Loaded skill" }, { name: "loaded", description: "Loaded command" }] });
        update("other-session", { sessionUpdate: "available_commands_update", availableCommands: [{ name: "foreign", description: "Foreign command" }] });
      }
      update(params.sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old question" } });
      update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old answer" } });
      send({ id, result: {} });
      if (process.env.FAKE_ACP_LOAD_COMMANDS === "1")
        update("other-session", { sessionUpdate: "available_commands_update", availableCommands: [{ name: "foreign-late", description: "Foreign late command" }] });
      return;
    case "session/prompt":
      await prompt(id, params);
      return;
    case "session/compact":
      if (process.env.FAKE_ACP_NO_COMPACT === "1") {
        send({ id, error: { code: -32601, message: "Method not found: session/compact" } });
        return;
      }
      send({ id, result: { summary: "Earlier turns were summarized." } });
      return;
    default:
      send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

async function prompt(id, params) {
  const sessionId = params.sessionId;
  const text = params.prompt.map((block) => block.text ?? "").join(" ");
  // A live catalog trigger belongs to the user's current prompt; a hand-off may quote it later.
  const lastText = params.prompt.at(-1)?.text ?? "";
  if (lastText.includes("commands-live")) {
    update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "live", description: "Live command" }, { name: "$live-skill", description: "Live skill" }] });
    update("other-session", { sessionUpdate: "available_commands_update", availableCommands: [{ name: "foreign-live", description: "Foreign live command" }] });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "catalog live" } });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }
  if (text.includes("crash")) {
    process.stderr.write("fatal: something broke in the fake agent\n");
    process.exit(3);
  }
  // The user's own last block decides: a handoff block ("Changes in this task…") must not look like a request to hang.
  if (lastText.includes("hang")) {
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "slow", title: "Run sleep", kind: "execute", status: "in_progress", rawInput: { command: "sleep 100" } });
    await new Promise((resolve) => cancelWaiters.set(sessionId, resolve));
    if (process.env.FAKE_ACP_IGNORE_CANCEL === "1") return;
    send({ id, result: { stopReason: "cancelled" } });
    return;
  }
  if (text.includes("mcp-tools")) {
    const server = sessionMcpServers[0];
    if (!server) {
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "no mcp servers" } });
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }
    try {
      const result = await useMcpServer(server, text);
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: result } });
    } catch (error) {
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `mcp error ${error.message}` } });
    }
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }
  if (text.includes("environment")) {
    const seen = ["ORVLET_TEST_ENV_VALUE", "ORVLET_TEST_OTHER", "ORVLET_SECRET_NOT_PASSED"].map((name) => `${name}=${process.env[name] ?? "(unset)"}`).join(" ");
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: seen } });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }
  if (text.includes("terminal")) {
    const created = await request("terminal/create", { sessionId, command: process.execPath, args: ["-e", "console.log('from-terminal'); process.exit(3)"] });
    if (created.error) {
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `terminal error ${created.error.code} ${created.error.message}` } });
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }
    const terminalId = created.result.terminalId;
    const exit = (await request("terminal/wait_for_exit", { sessionId, terminalId })).result;
    const out = (await request("terminal/output", { sessionId, terminalId })).result;
    const sleeper = (await request("terminal/create", { sessionId, command: process.execPath, args: ["-e", "setTimeout(() => {}, 60000)"] })).result.terminalId;
    await request("terminal/kill", { sessionId, terminalId: sleeper });
    const killed = (await request("terminal/wait_for_exit", { sessionId, terminalId: sleeper })).result;
    await request("terminal/release", { sessionId, terminalId });
    const outside = await request("terminal/create", { sessionId, command: "ls", cwd: "/" });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `exit ${exit.exitCode}; output ${JSON.stringify(out.output.trim())}; killed ${killed.signal}; outside ${outside.error?.code}` } });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }
  if (text.includes("fs")) {
    const answer = await request("fs/read_text_file", { sessionId, path: "/etc/hosts" });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `fs error ${answer.error?.code}` } });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }
  if (text.includes("permission")) {
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "edit-1",
      title: "Edit notes.txt",
      kind: "edit",
      status: "pending",
      locations: [{ path: `${params.cwd ?? process.cwd()}/notes.txt` }],
      content: [{ type: "diff", path: `${process.cwd()}/notes.txt`, oldText: "a\n", newText: "b\n" }],
    });
    const answer = await request("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "edit-1" },
      options: [
        { optionId: "yes-always", name: "Always", kind: "allow_always" },
        { optionId: "yes-once", name: "Once", kind: "allow_once" },
        { optionId: "no", name: "No", kind: "reject_once" },
      ],
    });
    const outcome = answer.result?.outcome;
    const verdict = outcome?.outcome === "selected" ? outcome.optionId : "cancelled";
    update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "edit-1",
      status: verdict === "yes-once" ? "completed" : "failed",
      ...(verdict === "yes-once" ? {} : { content: [{ type: "content", content: { type: "text", text: `rejected: ${verdict}` } }] }),
    });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `verdict ${verdict}` } });
    send({ id, result: { stopReason: verdict === "cancelled" ? "cancelled" : "end_turn" } });
    return;
  }
  if (text.includes("childwork")) {
    // Row 3225: a child task that finishes while this (parent) turn is still running. The final
    // answer is delayed so a fixture can observe the parent turn still open after the child ends.
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "child-1", title: "Delegate: check the greeting", kind: "task", status: "in_progress", rawInput: { prompt: "Check the greeting file" } });
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "child-1", status: "completed", content: [{ type: "content", content: { type: "text", text: "Child result: greeting checked" } }] });
    await new Promise((resolve) => setTimeout(resolve, 8_000));
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Parent finished after the child." } });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }
  if (text.includes("notice")) {
    update(sessionId, { sessionUpdate: "session_info_update", title: "Renamed by the agent" });
    update(sessionId, { sessionUpdate: "session_notice", level: "warning", message: "The agent reached 80% of its context." });
    update(sessionId, { sessionUpdate: "current_mode_update", currentModeId: "plan" });
    update(sessionId, { sessionUpdate: "session_info_update", _meta: { orvlet: { notice: { level: "error", text: "The agent could not read a file." } } } });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "noticed" } });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }
  // Default: a streamed answer with reasoning, a tool call with a diff, a plan and usage.
  update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking " } });
  update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hard." } });
  update(sessionId, { sessionUpdate: "plan", entries: [{ content: "Write the file", priority: "high", status: "in_progress" }] });
  update(sessionId, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Write hello.txt", kind: "edit", status: "pending", content: [{ type: "diff", path: "/tmp/hello.txt", newText: "hello\n" }] });
  update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" });
  update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
  update(sessionId, { sessionUpdate: "tool_call", toolCallId: "t2", title: "Run ls", kind: "execute", status: "completed", rawInput: { command: "ls" }, content: [{ type: "content", content: { type: "text", text: "hello.txt" } }] });
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } });
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "world." } });
  // An A2UI surface as an embedded resource (specs/a2ui-surfaces.md).
  if (process.env.FAKE_ACP_A2UI === "1")
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "resource", resource: { uri: "a2ui://fake/s", mimeType: "application/json+a2ui", text: JSON.stringify([{ version: "v0.9", createSurface: { surfaceId: "s", catalogId: "https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json" } }, { version: "v0.9", updateComponents: { surfaceId: "s", components: [{ id: "root", component: "Text", text: "Use ```code``` here" }] } }]) } } });
  // FAKE_ACP_NO_USAGE=1: an agent that reports no usage at all (the task view must show it as unknown, never zero).
  const reportsUsage = process.env.FAKE_ACP_NO_USAGE !== "1";
  if (reportsUsage) update(sessionId, { sessionUpdate: "usage_update", used: 1200, size: 200000 });
  send({ id, result: { stopReason: "end_turn", ...(reportsUsage ? { usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 } } : {}) } });
}


/** Connect to the first stdio MCP server, list its tools and call list_workspaces when offered. */
function useMcpServer(server, promptText = "") {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const entry of server.env ?? []) env[entry.name] = entry.value;
    const child = spawn(server.command, server.args ?? [], { stdio: ["pipe", "pipe", "pipe"], env });
    const pending = new Map();
    const reader = createInterface({ input: child.stdout });
    let nextId = 1;
    const fail = (error) => {
      child.kill("SIGKILL");
      reject(error);
    };
    reader.on("line", (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.id !== undefined && pending.has(message.id)) {
        const settle = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) settle.reject(new Error(message.error.message));
        else settle.resolve(message.result);
      }
    });
    child.once("close", (code, signal) => {
      const error = new Error(`MCP child closed (${signal ?? code})`);
      for (const request of pending.values()) request.reject(error);
      pending.clear();
    });
    child.stdin.on("error", fail);
    child.on("error", fail);
    const request = (method, params) =>
      new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { resolve: res, reject: rej });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    void (async () => {
      await request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "fake-acp", version: "1.0.0" },
      });
      const tools = await request("tools/list", {});
      const names = (tools.tools ?? []).map((tool) => tool.name);
      const target = names.includes("list_workspaces") ? "list_workspaces" : names[0];
      let answer = "no tools";
      if (target) {
        // The handoff names the task for its read tool (row 3178): call it the way the hint says.
        const taskId = /task_id ([A-Za-z0-9_.:-]+)\)/u.exec(promptText)?.[1];
        const called = await request("tools/call", { name: target, arguments: target === "read_transcript" && taskId ? { task_id: taskId } : {} });
        answer = (called.content ?? []).map((block) => block.text ?? "").join(" ");
      }
      child.stdin.end();
      child.kill("SIGKILL");
      resolve(`mcp tools ${names.join(",")}; ${target}: ${answer}`);
    })().catch(fail);
  });
}
