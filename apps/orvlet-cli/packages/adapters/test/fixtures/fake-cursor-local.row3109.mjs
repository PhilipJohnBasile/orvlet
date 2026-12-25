#!/usr/bin/env node
// Deterministic scripted stand-in for Cursor's local runtime (`cursor-agent acp`) used by Row 3109 tests.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logPath = process.env.FAKE_CURSOR_LOG;
const record = (entry) => {
  if (logPath) appendFileSync(logPath, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
};

record({
  event: "started",
  argv: process.argv.slice(2),
  ...(process.env.FAKE_CURSOR_ECHO_KEY === "1" ? { cursorApiKey: process.env.CURSOR_API_KEY ?? null } : {}),
});

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (sessionId, value) => send({ method: "session/update", params: { sessionId, update: value } });

const pending = new Map();
let nextRpcId = 5000;
const requestClient = (method, params) =>
  new Promise((resolve) => {
    const id = nextRpcId++;
    pending.set(id, resolve);
    send({ id, method, params });
  });

const cancelWaiters = new Map();
let sessionSeq = 0;

const state = {
  model: process.env.FAKE_CURSOR_BRACKET_MODELS === "1" ? "claude-opus-4-8[context=200k,effort=medium,fast=false]" : "composer-2",
  mode: "agent",
  effort: "medium",
};

function sessionOptionsPayload() {
  if (process.env.FAKE_CURSOR_BRACKET_MODELS === "1") {
    return {
      models: {
        currentModelId: state.model,
        availableModels: [
          {
            modelId: "claude-opus-4-8",
            name: "Claude Opus 4.8",
            supportedReasoningEfforts: ["low", "medium", "high"],
            supportsFastMode: true,
            contextSizes: ["200k", "1m"],
          },
          {
            modelId: "composer-2",
            name: "Composer 2",
          },
        ],
      },
      modes: {
        currentModeId: state.mode,
        availableModes: [
          { id: "agent", name: "Agent" },
          { id: "plan", name: "Plan" },
          { id: "ask", name: "Ask" },
        ],
      },
    };
  }
  return {
    configOptions: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: state.model,
        options: [
          { value: "composer-2", name: "Composer 2" },
          { value: "claude-opus-4-8", name: "Claude Opus 4.8" },
        ],
      },
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: state.mode,
        options: [
          { value: "agent", name: "Agent" },
          { value: "plan", name: "Plan" },
          { value: "ask", name: "Ask" },
        ],
      },
      {
        id: "reasoning_effort",
        name: "Reasoning",
        category: "thought_level",
        type: "select",
        currentValue: state.effort,
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ],
  };
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  record({ rpc: message });
  if (message.method === undefined && pending.has(message.id)) {
    pending.get(message.id)(message);
    pending.delete(message.id);
    return;
  }
  if (message.method === "session/cancel") {
    cancelWaiters.get(message.params?.sessionId)?.();
    return;
  }
  void handle(message);
});

async function handle(message) {
  const { id, method, params } = message;
  switch (method) {
    case "initialize":
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: process.env.FAKE_CURSOR_NO_LOAD !== "1",
            mcpCapabilities: { http: true, sse: true },
            promptCapabilities: {
              audio: false,
              embeddedContext: false,
              image: process.env.FAKE_CURSOR_NO_IMAGE !== "1",
            },
            sessionCapabilities: { list: {}, fork: {} },
          },
          authMethods: [
            {
              id: "cursor_login",
              name: "Cursor Login",
              description: "Authenticate using existing Cursor login credentials.",
            },
          ],
          agentInfo: { name: "cursor-agent", version: "2026.11.17-test" },
        },
      });
      return;

    case "session/new": {
      sessionSeq += 1;
      const sessionId = `cursor-sess-${process.pid}-${sessionSeq}`;
      send({ id, result: { sessionId, ...sessionOptionsPayload() } });
      update(sessionId, {
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "plan", description: "Create a plan" }],
      });
      return;
    }

    case "session/load": {
      if (process.env.FAKE_CURSOR_LOAD_FAIL === "1") {
        send({ id, error: { code: -32004, message: "Session not found" } });
        return;
      }
      update(params.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "replayed history that should be ignored" },
      });
      send({ id, result: { ...sessionOptionsPayload() } });
      return;
    }

    case "session/set_config_option":
      if (params.configId === "model") state.model = params.value;
      if (params.configId === "mode") state.mode = params.value;
      if (params.configId === "reasoning_effort") state.effort = params.value;
      send({ id, result: sessionOptionsPayload() });
      return;

    case "session/set_model":
      state.model = params.modelId;
      send({ id, result: {} });
      return;

    case "session/set_mode":
      state.mode = params.modeId;
      send({ id, result: {} });
      return;

    case "session/fork":
      send({ id, result: { sessionId: `${params.sessionId}-fork` } });
      return;

    case "session/compact":
      send({ id, result: { summary: "Cursor compacted older turns." } });
      return;

    case "session/list":
      send({
        id,
        result: {
          sessions: [{ sessionId: "cursor-listed-1", cwd: params.cwd, title: "Cursor Listed Session" }],
        },
      });
      return;

    case "session/prompt":
      await handlePrompt(id, params);
      return;

    default:
      send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

async function handlePrompt(id, params) {
  const sessionId = params.sessionId;
  const blocks = Array.isArray(params.prompt) ? params.prompt : [];
  const text = blocks.map((b) => b.text ?? "").join("\n");
  const lastText = blocks.filter((b) => b.type === "text").at(-1)?.text ?? "";

  if (lastText.includes("hang")) {
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tc-hang",
      title: "Waiting on long operation",
      kind: "execute",
      status: "in_progress",
    });
    await new Promise((resolve) => {
      cancelWaiters.set(sessionId, resolve);
    });
    cancelWaiters.delete(sessionId);
    send({ id, result: { stopReason: "cancelled" } });
    return;
  }

  if (lastText.includes("image-check")) {
    const images = blocks.filter((b) => b.type === "image");
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: `received ${images.length} image(s): ${images.map((img) => img.mimeType).join(",")}`,
      },
    });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }

  if (lastText.includes("permission-write")) {
    const reply = await requestClient("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "tc-edit-1", title: "Edit src/app.ts", kind: "edit", status: "pending" },
      options: [
        { optionId: "allow", kind: "allow_once", name: "Allow once" },
        { optionId: "deny", kind: "reject_once", name: "Reject" },
      ],
    });
    const chosen = reply?.result?.outcome?.optionId ?? reply?.result?.outcome?.outcome;
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `write-outcome:${chosen}` },
    });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }

  if (lastText.includes("permission-read")) {
    const reply = await requestClient("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "tc-read-1", title: "Read README.md", kind: "read", status: "pending" },
      options: [
        { optionId: "allow", kind: "allow_once", name: "Allow once" },
        { optionId: "deny", kind: "reject_once", name: "Reject" },
      ],
    });
    const chosen = reply?.result?.outcome?.optionId ?? reply?.result?.outcome?.outcome;
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `read-outcome:${chosen}` },
    });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }

  if (lastText.includes("readonly-child")) {
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "child-explore-1",
      title: "Explore: inspect auth flow",
      kind: "other",
      rawKind: "subagent",
      status: "in_progress",
      rawInput: { readonly: true, description: "Inspect auth flow", prompt: "Inspect auth files" },
    });
    const mutatingReply = await requestClient("session/request_permission", {
      sessionId,
      parentToolCallId: "child-explore-1",
      toolCall: {
        toolCallId: "child-step-exec",
        title: "Run rm -rf build",
        kind: "execute",
        status: "pending",
        _meta: { parentToolCallId: "child-explore-1" },
      },
      options: [
        { optionId: "allow", kind: "allow_once", name: "Allow once" },
        { optionId: "deny", kind: "reject_once", name: "Reject" },
      ],
    });
    const readReply = await requestClient("session/request_permission", {
      sessionId,
      parentToolCallId: "child-explore-1",
      toolCall: {
        toolCallId: "child-step-search",
        title: "Search auth references",
        kind: "search",
        status: "pending",
        _meta: { parentToolCallId: "child-explore-1" },
      },
      options: [
        { optionId: "allow", kind: "allow_once", name: "Allow once" },
        { optionId: "deny", kind: "reject_once", name: "Reject" },
      ],
    });
    update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "child-explore-1",
      status: "completed",
      rawOutput: { result: "Auth flow uses OS credential store." },
    });
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: `child-exec:${mutatingReply?.result?.outcome?.optionId},child-search:${readReply?.result?.outcome?.optionId}`,
      },
    });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }

  if (lastText.includes("slow-turn")) {
    await new Promise((resolve) => setTimeout(resolve, 120));
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `echo:${lastText.trim()}` },
    });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }

  // Default streaming scenario ("hello" or general prompt, including handoff echo check).
  update(sessionId, {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "Planning Cursor response..." },
  });
  update(sessionId, {
    sessionUpdate: "plan",
    entries: [{ content: "Inspect workspace", status: "completed", priority: "high" }],
  });
  update(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "tc-1",
    title: "Read package.json",
    kind: "read",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "{\"name\":\"demo\"}" } }],
  });
  update(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: `Cursor(${state.model}|${state.mode}|${state.effort}): ` },
  });
  update(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: text.includes("Context handed over by Orvlet") ? "received-handoff" : "Hello from Cursor." },
  });
  update(sessionId, {
    sessionUpdate: "usage_update",
    used: 420,
    size: 200000,
  });
  send({
    id,
    result: {
      stopReason: "end_turn",
      usage: { inputTokens: 300, outputTokens: 120, totalTokens: 420 },
    },
  });
}
