// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-CPU verification for Wave 2 Live-Delivery MCP tools (`ld_begin`, `ld_publish`,
// `ld_status`, `ld_done`) and bounded secret redaction on harvested `bench-repo` traces
// (`specs/qwen-execution-hardening.md` §14, §16).

import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createOrvletMcpServer, type McpBridgeCaller } from "../src/mcp-serve/server.js";
import { LiveDeliverySessionTracker } from "../src/mcp-serve/live-delivery-tools.js";
import { buildHarvestedTeacherBundle } from "../src/bench-repo-recorder.js";
import type { BenchRepoAttemptRecord } from "../src/bench-repo-replay-input.js";
import type { auditTeacherPool } from "../src/bench-repo-teacher-policy.js";

test("W2 §16 Live-Delivery MCP tools stream milestones, drain mid-task steering, and block premature ld_done", async () => {
  const tracker = new LiveDeliverySessionTracker({ now: () => 1_700_000_000_000 });
  const unusedBridge: McpBridgeCaller = async () => {
    throw new Error("Live-delivery tools must not require a bridge call");
  };
  const server = createOrvletMcpServer({
    bridge: unusedBridge,
    version: "2026.12.1",
    progressive: true,
    liveDelivery: tracker,
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "wave2-test", version: "1.0.0" });
  await client.connect(clientTransport);

  try {
    // Progressive mode discovers all four ld_* tools via tool_search.
    const searchRes = await client.callTool({
      name: "tool_search",
      arguments: { query: "live delivery milestone steering" },
    });
    const unlocked = (searchRes.structuredContent as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    for (const name of ["ld_begin", "ld_publish", "ld_status", "ld_done"]) {
      assert.ok(unlocked.includes(name), `Expected ${name} in progressive tool_search results`);
    }

    // Begin with target_milestones = 2.
    const begun = await client.callTool({
      name: "ld_begin",
      arguments: { goal: "Ship Qwen Wave 2", target_milestones: 2 },
    });
    assert.equal((begun.structuredContent as { active: boolean }).active, true);
    assert.equal((begun.structuredContent as { remainingMilestones: number }).remainingMilestones, 2);

    // Queue user steering feedback mid-task; ld_publish drains and returns it immediately.
    tracker.enqueueSteering("Keep XML entity decoding single-boundary");
    const pub1 = await client.callTool({
      name: "ld_publish",
      arguments: { milestone: "M1", summary: "Adapters hardened", artifacts: ["qwen38-kapitsa-compat.ts"] },
    });
    const pub1Data = pub1.structuredContent as {
      milestone: { index: number };
      steeringFeedback: Array<{ message: string }>;
      state: { remainingMilestones: number };
    };
    assert.equal(pub1Data.milestone.index, 1);
    assert.equal(pub1Data.steeringFeedback[0]?.message, "Keep XML entity decoding single-boundary");
    assert.equal(pub1Data.state.remainingMilestones, 1);

    // Premature ld_done blocks while milestone budget remains.
    const blockedDone = await client.callTool({
      name: "ld_done",
      arguments: { summary: "Trying to stop early" },
    });
    assert.equal((blockedDone.structuredContent as { blocked: boolean }).blocked, true);

    // Publish second milestone, then queue new steering feedback -> ld_done blocks until drained.
    await client.callTool({
      name: "ld_publish",
      arguments: { milestone: "M2", summary: "Core & CLI hardened" },
    });
    tracker.enqueueSteering("Double check license check");
    const blockedBySteer = await client.callTool({
      name: "ld_done",
      arguments: { summary: "Almost done" },
    });
    const steerBlockedData = blockedBySteer.structuredContent as {
      blocked: boolean;
      steeringFeedback: Array<{ message: string }>;
    };
    assert.equal(steerBlockedData.blocked, true);
    assert.equal(steerBlockedData.steeringFeedback[0]?.message, "Double check license check");

    // Once steering is consumed and milestone budget met, ld_done completes cleanly.
    const finished = await client.callTool({
      name: "ld_done",
      arguments: { summary: "All milestones shipped and verified" },
    });
    assert.equal((finished.structuredContent as { completed: boolean; blocked: boolean }).completed, true);
    assert.equal((finished.structuredContent as { completed: boolean; blocked: boolean }).blocked, false);

    const status = await client.callTool({ name: "ld_status", arguments: {} });
    assert.equal((status.structuredContent as { state: { completed: boolean } }).state.completed, true);
  } finally {
    await client.close();
    await server.close();
  }
});

test("W2 §14 buildHarvestedTeacherBundle redacts accidentally printed credentials from visible traces", () => {
  const secretStdout =
    "FAIL test_auth: key=AKIA1234567890ABCDEF alibaba=LTAI5t9AbCdEfGhIjKlMnOpQ hf=hf_AbCdEfGhIjKlMnOpQrStUvWxYz";
  const attempt: BenchRepoAttemptRecord = {
    taskId: "task-1",
    modelId: "teacher-a",
    servedModel: "qwen3.8-27b",
    turns: 1,
    inputTokens: 100,
    outputTokens: 50,
    toolFailures: 0,
    agentWallMs: 500,
    verifyLatencyMs: 200,
    patchApplied: true,
    verifyPassed: true,
    verifyExitCode: 0,
    toolCalls: [{ toolName: "run_pytest", scope: "main" }],
    trackedGitDiffPaths: ["src/a.py"],
    episode: [
      {
        turn: 0,
        tools: [
          {
            role: "tool",
            name: "run_pytest",
            callFingerprint: "a".repeat(64),
            visibility: "agent",
            outcome: "ok",
            exitCode: 0,
            stdout: secretStdout,
          },
        ],
      },
    ],
  };
  const admission = {
    passed: true,
    policySha256: "policy-sha",
    eligibleTraceCount: 1,
    studentLineageTraceCount: 0,
    admitted: [
      {
        modelId: "teacher-a",
        teacherModelId: "qwen3.8-27b",
        taskId: "task-1",
        studentLineage: false,
      },
    ],
  } as unknown as ReturnType<typeof auditTeacherPool>;

  const bundle = buildHarvestedTeacherBundle([attempt], admission, "manifest-sha");
  assert.ok(bundle.secretsRedactedCount >= 6);
  const harvestedStdout = bundle.traces[0]?.visibleEpisodeTurns[0]?.tools[0]?.stdout ?? "";
  assert.equal(harvestedStdout.includes("AKIA1234567890ABCDEF"), false);
  assert.equal(harvestedStdout.includes("LTAI5t9AbCdEfGhIjKlMnOpQ"), false);
  assert.equal(harvestedStdout.includes("hf_AbCdEfGhIjKlMnOpQrStUvWxYz"), false);
  assert.ok(harvestedStdout.includes("[REDACTED]"));
});
