// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/external-agent-depth.ws2f.test.ts
// WS-2F (specs/cursor-local-agent-row3109.md, specs/external-agents.md):
// - Cursor "Edit from here" rewind (native checkpoint rewind + structured unsupported fallback)
// - Antigravity ACP rewind, native goal progress projection, and Auto review forwarding
// - OpenCode native goals/todos, background shell & image jobs, and connected-server usage limits
import assert from "node:assert/strict";
import test from "node:test";
import type {
  ExternalAgentTurnHandlers,
  ExternalAgentUpdate,
} from "@orvlet/contracts";
import { parseOpenCodeUsageLimitsResponse, type OpenCodeTaskCommand, type OpenCodeTaskResponse } from "@orvlet/shared/opencode-server";
import type { ExternalAgentTransport, ExternalAgentTransportFactory } from "../src/external-agent/agent-process.js";
import { AcpExternalAgent } from "../src/external-agent/acp-external-agent.js";
import { cursorLocalDriver } from "../src/external-agent/cursor-local-driver.js";
import { NativeExternalAgent } from "../src/external-agent/native-agent.js";
import { OpenCodeExternalAgent } from "../src/external-agent/opencode-external-agent.js";

interface RpcMessage {
  jsonrpc: "2.0";
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

function createScriptedTransport(
  onMessage: (message: RpcMessage, emit: (payload: Record<string, unknown>) => void) => void | Promise<void>,
): { factory: ExternalAgentTransportFactory; seen: RpcMessage[] } {
  const seen: RpcMessage[] = [];
  const factory: ExternalAgentTransportFactory = ({ onStdout, onExit }) => {
    let exited = false;
    let buffer = "";
    const emit = (payload: Record<string, unknown>) => {
      if (exited) return;
      onStdout(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
    };
    const transport: ExternalAgentTransport = {
      pid: 4242,
      get hasExited() {
        return exited;
      },
      write(chunk: string) {
        buffer += chunk;
        for (;;) {
          const idx = buffer.indexOf("\n");
          if (idx === -1) break;
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as RpcMessage;
          seen.push(msg);
          void onMessage(msg, emit);
        }
      },
      async stop() {
        if (exited) return;
        exited = true;
        onExit({ code: 0, signal: null });
      },
    };
    return transport;
  };
  return { factory, seen };
}

function createRecorder() {
  const updates: ExternalAgentUpdate[] = [];
  const notices: string[] = [];
  const permissions: string[] = [];
  const handlers: ExternalAgentTurnHandlers = {
    onUpdate: (update) => updates.push(update),
    onNotice: (message) => notices.push(message),
    requestPermission: async (req) => {
      permissions.push(req.toolCall.title);
      return "allow_once";
    },
  };
  return { updates, notices, permissions, handlers };
}

test("Cursor local driver supports native Edit-from-here checkpoint rewind and structured unsupported fallback", async (t) => {
  let turnSeq = 0;
  let advertiseRewind = true;
  let rewindMode: "ok" | "not_found" | "method_not_found" = "ok";

  const { factory, seen } = createScriptedTransport((msg, emit) => {
    if (msg.method === "initialize") {
      emit({
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true },
            sessionCapabilities: { list: {}, fork: {}, ...(advertiseRewind ? { rewind: {} } : {}) },
          },
          agentInfo: { name: "cursor-agent", version: "2026.11.20" },
        },
      });
      return;
    }
    if (msg.method === "session/new") {
      emit({ id: msg.id, result: { sessionId: "cursor-s1", configOptions: [] } });
      return;
    }
    if (msg.method === "session/prompt") {
      turnSeq += 1;
      const sid = String(msg.params?.sessionId);
      emit({
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `reply-${turnSeq}` },
            _meta: { cursor: { checkpointId: `cp-${turnSeq}`, runId: `run-${turnSeq}` } },
          },
        },
      });
      emit({ id: msg.id, result: { stopReason: "end_turn", checkpointId: `cp-${turnSeq}`, runId: `run-${turnSeq}` } });
      return;
    }
    if (msg.method === "session/rewind") {
      if (rewindMode === "method_not_found") {
        emit({ id: msg.id, error: { code: -32601, message: "Method not found: session/rewind" } });
        return;
      }
      if (rewindMode === "not_found") {
        emit({ id: msg.id, error: { code: -32602, message: "Unknown checkpoint id" } });
        return;
      }
      emit({ id: msg.id, result: { sessionId: String(msg.params?.sessionId), rewound: true } });
    }
  });

  const agent = new NativeExternalAgent({
    binding: { version: 1, agentId: "cursor", title: "Cursor", useWorktree: false },
    workspacePath: "/work/repo",
    driver: cursorLocalDriver,
    resolveLaunch: async () => ({
      command: "cursor-agent",
      args: ["acp"],
      env: {},
      installHint: "Install Cursor CLI",
      transport: factory,
    }),
    directoryExists: async () => true,
    clientVersion: "test",
  });
  t.after(() => agent.close());

  const rec = createRecorder();
  await agent.runTurn({ prompt: [{ type: "text", text: "turn 1" }], cwd: "/work/repo", signal: new AbortController().signal, handlers: rec.handlers });
  await agent.runTurn({ prompt: [{ type: "text", text: "turn 2" }], cwd: "/work/repo", signal: new AbortController().signal, handlers: rec.handlers });

  // Native rewind back to keptMessageCount: 2 -> resolves cp-1 / run-1!
  const rewound = await agent.rollbackSession({ keptMessageCount: 2, targetMessageId: "msg-2" });
  assert.equal(rewound.native, true);
  assert.equal(rewound.acpSessionId, "cursor-s1");
  const rewindCall = seen.find((m) => m.method === "session/rewind");
  assert.equal(rewindCall?.params?.checkpointId, "cp-1");
  assert.equal(rewindCall?.params?.runId, "run-1");
  assert.equal(agent.binding().acpSessionId, "cursor-s1");

  // Unknown checkpoint returns structured checkpoint_not_found and drops stale session.
  rewindMode = "not_found";
  const missing = await agent.rollbackSession({ checkpointId: "cp-missing" });
  assert.equal(missing.native, false);
  assert.equal(missing.reasonCode, "checkpoint_not_found");
  assert.equal(agent.binding().acpSessionId, undefined);

  // Older Cursor CLI without rewind capability returns structured rewind_unsupported.
  advertiseRewind = false;
  await agent.runTurn({ prompt: [{ type: "text", text: "turn 3" }], cwd: "/work/repo", signal: new AbortController().signal, handlers: rec.handlers });
  const unsupported = await agent.rollbackSession({ keptMessageCount: 0 });
  assert.equal(unsupported.native, false);
  assert.equal(unsupported.reasonCode, "rewind_unsupported");
  assert.equal(agent.binding().acpSessionId, undefined);
});

test("Antigravity ACP supports native rewind, native goals, and Auto review without skipping permissions", async (t) => {
  let advertiseRewind = true;
  let nextReqId = 900;
  let pendingPermResolve: ((msg: RpcMessage) => void) | undefined;

  const { factory, seen } = createScriptedTransport(async (msg, emit) => {
    if (msg.method === undefined && pendingPermResolve) {
      const resolve = pendingPermResolve;
      pendingPermResolve = undefined;
      resolve(msg);
      return;
    }
    if (msg.method === "initialize") {
      emit({
        id: msg.id,
        result: {
          protocolVersion: 2,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { ...(advertiseRewind ? { rewind: {} } : {}) },
            _meta: {
              antigravity: {
                rewind: advertiseRewind,
                nativeGoals: true,
                autoReview: true,
              },
            },
          },
          agentInfo: { name: "antigravity", version: "2.0" },
        },
      });
      return;
    }
    if (msg.method === "session/new") {
      emit({
        id: msg.id,
        result: {
          sessionId: "ag-s1",
          configOptions: [
            {
              id: "autoReview",
              name: "Auto review",
              type: "boolean",
              currentValue: false,
            },
          ],
        },
      });
      return;
    }
    if (msg.method === "session/set_config_option") {
      emit({
        id: msg.id,
        result: {
          configOptions: [
            {
              id: "autoReview",
              name: "Auto review",
              type: "boolean",
              currentValue: Boolean(msg.params?.value),
            },
          ],
        },
      });
      return;
    }
    if (msg.method === "session/prompt") {
      const sid = String(msg.params?.sessionId);
      emit({
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "goal_started", goalId: "g-1", objective: "Ship WS-2F", status: "active", rounds: 0 },
        },
      });
      emit({
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "goal_updated", goalId: "g-1", objective: "Ship WS-2F", status: "in_progress", rounds: 2 },
        },
      });
      // Permission request MUST still route to the user even when Auto review is enabled.
      const permId = nextReqId++;
      const permAnswer = new Promise<RpcMessage>((resolve) => {
        pendingPermResolve = resolve;
      });
      emit({
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: { toolCallId: "tc-ag-1", title: "Run tests", kind: "execute", status: "pending" },
          options: [
            { optionId: "allow", kind: "allow_once", name: "Allow once" },
            { optionId: "deny", kind: "reject_once", name: "Reject" },
          ],
        },
      });
      await permAnswer;
      emit({
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "goal_completed",
            goalId: "g-1",
            objective: "Ship WS-2F",
            status: "completed",
            rounds: 3,
            reason: "All checks green",
          },
        },
      });
      emit({ id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (msg.method === "session/rewind") {
      emit({ id: msg.id, result: { sessionId: "ag-s1-rewound" } });
    }
  });

  const agent = new AcpExternalAgent({
    binding: {
      version: 1,
      agentId: "antigravity",
      title: "Antigravity",
      useWorktree: false,
      selectedOptions: { autoReview: "on" },
    },
    workspacePath: "/work/repo",
    resolveLaunch: async () => ({
      command: "agy",
      args: ["acp"],
      env: {},
      installHint: "Install Antigravity CLI",
      transport: factory,
    }),
    directoryExists: async () => true,
    clientVersion: "test",
  });
  t.after(() => agent.close());

  const rec = createRecorder();
  await agent.runTurn({
    prompt: [{ type: "text", text: "go" }],
    cwd: "/work/repo",
    signal: new AbortController().signal,
    handlers: rec.handlers,
  });

  // Verify session/new forwarded _meta.antigravity.autoReview: true and set_config_option sent boolean true.
  const sessionNew = seen.find((m) => m.method === "session/new");
  assert.deepEqual(sessionNew?.params?._meta, { antigravity: { autoReview: true } });
  const setAutoReview = seen.find((m) => m.method === "session/set_config_option" && m.params?.configId === "autoReview");
  assert.equal(setAutoReview?.params?.value, true);

  // Verify user permission was still prompted (Auto review never bypasses Orvlet approvals).
  assert.deepEqual(rec.permissions, ["Run tests"]);

  // Verify native goals projected cleanly as goal_started -> goal_updated -> goal_completed.
  const goalUpdates = rec.updates.filter(
    (u): u is Extract<ExternalAgentUpdate, { type: "goal" }> => u.type === "goal",
  );
  assert.deepEqual(
    goalUpdates.map((u) => [u.goal.event, u.goal.status, u.goal.rounds]),
    [
      ["goal_started", "active", 0],
      ["goal_updated", "in_progress", 2],
      ["goal_completed", "completed", 3],
    ],
  );

  // Verify native rewind works and updates binding session ID.
  const rewound = await agent.rollbackSession({ keptMessageCount: 2, targetMessageId: "m-2" });
  assert.equal(rewound.native, true);
  assert.equal(rewound.acpSessionId, "ag-s1-rewound");
  assert.equal(agent.binding().acpSessionId, "ag-s1-rewound");

  // Unadvertised rewind returns structured rewind_unsupported.
  advertiseRewind = false;
  await agent.restartSession("/work/repo");
  const unsupported = await agent.rollbackSession({ keptMessageCount: 0 });
  assert.equal(unsupported.native, false);
  assert.equal(unsupported.reasonCode, "rewind_unsupported");
});

test("OpenCode projects native goals, todo checklists, background shell & image jobs, and usage limits", async (t) => {
  const eventsQueue: unknown[] = [
    { type: "session.inbox.delivered", data: { sessionID: "oc-1", inboxID: "" } },
    { type: "session.step.started", data: { sessionID: "oc-1", assistantMessageID: "asst-1" } },
    {
      type: "session.goal.started",
      data: { sessionID: "oc-1", goalId: "oc-g1", objective: "Verify build", status: "active" },
    },
    {
      type: "session.todo.updated",
      data: {
        sessionID: "oc-1",
        todos: [
          { content: "Run tests", status: "in_progress", priority: "high" },
          { content: "Check lint", status: "pending", priority: "medium" },
        ],
      },
    },
    {
      type: "session.shell.started",
      data: { sessionID: "oc-1", shellID: "sh-1", command: "pnpm test", status: "running" },
    },
    {
      type: "session.shell.completed",
      data: { sessionID: "oc-1", shellID: "sh-1", command: "pnpm test", status: "completed", exitCode: 0, outputPath: "/tmp/sh-1.log" },
    },
    {
      type: "session.image_job.completed",
      data: {
        sessionID: "oc-1",
        jobId: "img-7",
        title: "App icon",
        status: "completed",
        model: "flux-dev",
        previewPath: "/tmp/icon-preview.png",
      },
    },
    {
      type: "session.goal.completed",
      data: { sessionID: "oc-1", goalId: "oc-g1", objective: "Verify build", status: "completed", rounds: 2 },
    },
    {
      type: "usage.limits.updated",
      data: {
        rolling: { used: 45, limit: 100, resetsAt: "2026-11-21T12:00:00.000Z" },
        usageURL: "https://opencode.ai/usage",
      },
    },
    { type: "session.execution.succeeded", data: { sessionID: "oc-1" } },
  ];

  let promptId = "";
  let eventIndex = 0;
  const transport = {
    async request(cmd: OpenCodeTaskCommand): Promise<OpenCodeTaskResponse> {
      if (cmd.op === "connect") {
        return {
          token: "tok-1",
          catalog: {
            models: [{ providerId: "openai", id: "gpt-5", name: "GPT-5" }],
            agents: [{ id: "build", name: "Build", mode: "primary" }],
          },
          usageLimits: {
            available: true,
            checkedAt: "2026-11-21T02:00:00.000Z",
            windows: [{ id: "weekly", label: "Weekly limit", usedPercent: 32.5, scope: "go" }],
            usageUrl: "https://opencode.ai/usage",
          },
        };
      }
      if (cmd.op === "prepare") {
        return {
          target: {
            url: "http://127.0.0.1:4096",
            line: "2",
            sessionID: "oc-1",
            workspaceKey: "/work/repo",
            directory: "/work/repo",
          },
        };
      }
      if (cmd.op === "prompt") {
        promptId = cmd.messageID;
        (eventsQueue[0] as { data: { inboxID: string } }).data.inboxID = promptId;
        return {};
      }
      if (cmd.op === "next") {
        const next = eventsQueue[eventIndex++];
        return { event: next };
      }
      return {};
    },
  };

  const agent = new OpenCodeExternalAgent({
    binding: {
      version: 1,
      agentId: "opencode",
      title: "OpenCode",
      useWorktree: false,
      selectedOptions: { model: JSON.stringify(["openai", "gpt-5"]), agent: "build" },
    },
    workspacePath: "/work/repo",
    transport,
  });
  t.after(() => agent.close());

  const rec = createRecorder();
  const result = await agent.runTurn({
    prompt: [{ type: "text", text: "check build" }],
    cwd: "/work/repo",
    signal: new AbortController().signal,
    handlers: rec.handlers,
  });
  assert.equal(result.stopReason, "end_turn");

  const goals = rec.updates.filter((u): u is Extract<ExternalAgentUpdate, { type: "goal" }> => u.type === "goal");
  assert.deepEqual(goals.map((g) => [g.goal.event, g.goal.status]), [["goal_started", "active"], ["goal_completed", "completed"]]);

  const plans = rec.updates.filter((u): u is Extract<ExternalAgentUpdate, { type: "plan" }> => u.type === "plan");
  assert.equal(plans.length, 1);
  assert.equal(plans[0]!.entries.length, 2);

  const jobs = rec.updates.filter((u): u is Extract<ExternalAgentUpdate, { type: "background_job" }> => u.type === "background_job");
  assert.deepEqual(
    jobs.map((j) => [j.job.kind, j.job.jobId, j.job.status]),
    [
      ["shell", "sh-1", "running"],
      ["shell", "sh-1", "completed"],
      ["image", "img-7", "completed"],
    ],
  );
  assert.equal(jobs[2]!.job.previewPath, "/tmp/icon-preview.png");

  const limitsUpdates = rec.updates.filter((u): u is Extract<ExternalAgentUpdate, { type: "usage_limits" }> => u.type === "usage_limits");
  assert.equal(limitsUpdates.length, 2);
  assert.equal(limitsUpdates[0]!.limits.windows[0]!.usedPercent, 32.5);
  assert.equal(limitsUpdates[1]!.limits.windows[0]!.usedPercent, 45);
  assert.equal(agent.usageLimits()?.windows[0]!.id, "weekly");
});

test("parseOpenCodeUsageLimitsResponse parses Go meters, Console budgets, data:null, and strips unsafe usageURL", () => {
  const checkedAt = "2026-11-21T02:00:00.000Z";

  // data: null -> explicit unauthenticated snapshot (never fabricated).
  assert.deepEqual(parseOpenCodeUsageLimitsResponse({ data: null }, { checkedAt }), {
    available: false,
    reason: "unauthenticated",
    checkedAt,
    windows: [],
  });

  // Go rolling/weekly/monthly + Console budgets + unsafe javascript: URL rejected.
  const parsed = parseOpenCodeUsageLimitsResponse(
    {
      data: {
        rolling: { used: 150, limit: 100 }, // clamped to 100
        weekly: { utilization: 0.425, resetsAt: 1_800_000_000 },
        budgets: [{ id: "console-1", name: "Team Console", usedPercent: 61.2 }],
        usageURL: "javascript:alert(1)",
      },
    },
    { checkedAt },
  );
  assert.ok(parsed);
  assert.equal(parsed.available, true);
  assert.equal(parsed.usageUrl, undefined);
  assert.equal(parsed.windows.length, 3);
  assert.equal(parsed.windows[0]!.usedPercent, 100);
  assert.equal(parsed.windows[1]!.usedPercent, 42.5);
  assert.equal(parsed.windows[2]!.id, "budget:console-1");
});
