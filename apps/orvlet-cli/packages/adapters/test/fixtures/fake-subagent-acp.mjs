#!/usr/bin/env node
// Synthetic ACP agent fixture for row 3103 verification (specs/external-agents.md).
// Speaks JSON-RPC 2.0 over stdio with zero real model/network/provider dependencies.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logPath = process.env.FAKE_SUBAGENT_ACP_LOG;
function record(entry) {
  if (logPath) appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
}
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}
function update(sessionId, sessionUpdate) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: sessionUpdate } });
}

let sessionCount = 0;

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  record(msg);
  void handle(msg);
});

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-subagent-acp", title: "Fake Subagent ACP", version: "1.0.0" },
        agentCapabilities: { loadSession: true },
      },
    });
  }
  if (method === "session/new") {
    sessionCount += 1;
    return send({
      jsonrpc: "2.0",
      id,
      result: { sessionId: `acp-parent-session-${sessionCount}` },
    });
  }
  if (method === "session/load") {
    return send({
      jsonrpc: "2.0",
      id,
      result: { sessionId: params.sessionId },
    });
  }
  if (method === "session/cancel") {
    return;
  }
  if (method === "session/prompt") {
    const sessionId = params.sessionId;
    const text = (params.prompt ?? []).map((b) => b.text ?? "").join(" ");

    if (text.includes("delegate-complete")) {
      update("stale-remote-session", { sessionUpdate: "subagent_update", childId: "foreign-child", role: "FOREIGN", status: "completed", result: "MUST NOT ENTER PARENT" });

      // 1. Ordinary parent read tool so we verify parent history vs pinned read-only child list.
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "parent_read_1",
        title: "Read package.json",
        kind: "read",
        status: "completed",
        locations: [{ path: "/workspace/package.json", line: 1 }],
        content: [{ type: "content", content: { type: "text", text: "{\"name\":\"demo\"}" } }],
      });

      // 2. Task tool kind subagent with nested step tool calls + explicit final result.
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "sub_research",
        title: "Agent",
        kind: "task",
        status: "in_progress",
        rawInput: {
          subagent_type: "Codebase Researcher",
          description: "Audit auth boundaries",
          prompt: "Find auth boundaries and verify session token checks.",
        },
      });
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "sub_research_step_1",
        parentToolCallId: "sub_research",
        title: "Read src/auth.ts",
        kind: "read",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "export function verifyToken() {}" } }],
      });
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "sub_research_step_2",
        parentToolCallId: "sub_research",
        title: "Grep sessionStore",
        kind: "search",
        status: "completed",
      });
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "sub_research",
        status: "completed",
        rawOutput: {
          agentId: "sub_research",
          result: "Auth boundaries verified in src/auth.ts.",
        },
      });

      // 3. Native child session reported via direct subagent_update notifications.
      update(sessionId, {
        sessionUpdate: "subagent_update",
        childId: "sub_native",
        childSessionId: "native-sess-42",
        role: "Migration Verifier",
        title: "Verify SQLite schema",
        prompt: "Check migration invariants on startup.",
        status: "in_progress",
        steps: [{ id: "nat-s1", title: "Run migration dry-run", status: "completed" }],
      });
      update(sessionId, {
        sessionUpdate: "subagent_update",
        childId: "sub_native",
        childSessionId: "native-sess-42",
        status: "completed",
        steps: [
          { id: "nat-s1", title: "Run migration dry-run", status: "completed" },
          { id: "nat-s2", title: "Inspect foreign keys", status: "completed" },
        ],
        output: { result: "All migration invariants hold." },
      });

      // 4. Batch subagent launch with two children.
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "batch_1",
        title: "invoke_subagent",
        kind: "task",
        status: "in_progress",
        rawInput: {
          Subagents: [
            { Role: "Lint Checker", Prompt: "Check lint rules", id: "batch_child_a" },
            { Role: "Doc Auditor", Prompt: "Check spec headings", id: "batch_child_b" },
          ],
        },
      });
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "batch_1",
        status: "completed",
        rawOutput: {
          results: [
            {
              childId: "batch_child_a",
              status: "completed",
              steps: ["Checked 12 files"],
              result: "Zero lint issues.",
            },
            {
              childId: "batch_child_b",
              status: "completed",
              steps: ["Checked specs/external-agents.md"],
              result: "Headings match policy.",
            },
          ],
        },
      });

      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Parent synthesis complete." },
      });
      return send({
        jsonrpc: "2.0",
        id,
        result: { stopReason: "end_turn", usage: { inputTokens: 400, outputTokens: 80, totalTokens: 480 } },
      });
    }

    if (text.includes("delegate-edge-cases")) {
      // Malformed child updates that must be ignored without crashing the parent turn.
      update(sessionId, {
        sessionUpdate: "subagent_update",
        role: "Missing ID Child",
        status: "in_progress",
      });
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "malformed_batch",
        title: "invoke_subagent",
        kind: "task",
        status: "completed",
        rawInput: { Subagents: [null, "not-an-object", 42] },
      });

      // Incomplete #1: still in_progress when parent turn ends (must never guess step or parent text as result).
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "child_unfinished",
        title: "Agent",
        kind: "task",
        status: "in_progress",
        rawInput: {
          role: "Slow Explorer",
          description: "Deep scan",
          prompt: "Scan every package directory",
          steps: [{ id: "u-step-1", title: "Scanning workspace", status: "running" }],
        },
      });

      // Incomplete #2: marked completed by external agent, but without any final result payload.
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "child_no_result",
        title: "Task",
        kind: "task",
        status: "completed",
        rawInput: {
          role: "Silent Worker",
          prompt: "Check silent path",
          steps: [{ id: "s-step-1", title: "Opened config", status: "completed" }],
        },
        rawOutput: {},
      });

      // Stale-fenced child: settles as completed with "Verified v1.", then receives a stale late update.
      update(sessionId, {
        sessionUpdate: "subagent_update",
        childId: "child_stale_fenced",
        role: "Fenced Reviewer",
        prompt: "Verify v1 contract",
        status: "completed",
        steps: [{ id: "f-step-1", title: "Checked contract", status: "completed" }],
        output: { result: "Verified v1." },
      });
      update(sessionId, {
        sessionUpdate: "subagent_update",
        childId: "child_stale_fenced",
        role: "Fenced Reviewer",
        status: "in_progress",
        steps: [{ id: "f-step-2", title: "Late stale step", status: "running" }],
        output: { result: "Stale overwrite v2!" },
      });
      update(sessionId, {
        sessionUpdate: "subagent_update",
        childId: "child_stale_fenced",
        status: "completed",
        output: { result: "Stale overwrite v2!" },
      });

      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Edge-case turn finished." },
      });
      return send({
        jsonrpc: "2.0",
        id,
        result: { stopReason: "end_turn" },
      });
    }

    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `Parent follow-up answered: ${text}` },
    });
    return send({
      jsonrpc: "2.0",
      id,
      result: { stopReason: "end_turn" },
    });
  }

  if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}
