// Run with: pnpm exec tsx --test packages/services/test/replayService.test.ts
// specs/session-replay.md: the Host service only reads (the task snapshot, the subagent list and
// each subagent's snapshot). It never sends a prompt or command, never starts a tool and never
// calls a model: the fake ports fail on anything else.
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletSessionSubagentsResult, OrvletTaskSnapshot } from "@orvlet/shared";
import { createReplayService, type ReplayAgentPort, type ReplayTaskPort } from "../src/replay/replayService.js";

function snapshot(messages: OrvletTaskSnapshot["messages"], title = "Recorded"): OrvletTaskSnapshot {
  return { meta: { taskId: "t1", title } as OrvletTaskSnapshot["meta"], messages } as OrvletTaskSnapshot;
}

/** Any property other than the allowed read is a test failure (sendPrompt, commands, tools…). */
function readOnly<T extends object>(allowed: T): T {
  return new Proxy(allowed, {
    get(target, property, receiver) {
      if (typeof property === "string" && !(property in target) && property !== "then") {
        throw new Error(`replay must not use ${property}`);
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

const subagents: OrvletSessionSubagentsResult = {
  revision: 1,
  childSessionIds: ["c1", "c2"],
  running: [],
  ended: {
    total: 2,
    items: [
      { childSessionId: "c1", toolCallId: "call-1", subagentType: "explore", title: "Look around", status: "success", startedAt: 10 },
      { childSessionId: "c2", subagentType: "plan", title: "Broken", status: "failed", startedAt: 20 },
    ],
  },
};

test("replays read snapshots and subagents only and never act on the task", async () => {
  const reads: string[] = [];
  const tasks = readOnly<ReplayTaskPort>({
    async getTaskSnapshot(params) {
      reads.push(`snapshot:${params.taskId}`);
      assert.equal(params.workspacePath, "/w");
      assert.equal(params.workspaceIdentity, "local:w");
      if (params.taskId === "c2") throw new Error("child history gone");
      if (params.taskId === "c1") return snapshot([{ role: "assistant", content: "child work", timestamp: 11 }]);
      return snapshot([
        { role: "user", content: "Go", timestamp: 1 },
        {
          role: "assistant",
          content: "",
          timestamp: 2,
          tools: [{ toolName: "Agent", status: "completed", input: { description: "explore" }, raw: { callId: "call-1" } }],
        },
      ]);
    },
  });
  const agent = readOnly<ReplayAgentPort>({
    async listSessionSubagents(params) {
      reads.push(`subagents:${params.sessionId}`);
      return subagents;
    },
  });
  const service = createReplayService({ tasks, agent, now: () => 42 });
  const replay = await service.getReplay({ workspacePath: "/w", workspaceIdentity: " local:w ", taskId: "t1" });
  assert.deepEqual(reads, ["snapshot:t1", "subagents:t1", "snapshot:c1", "snapshot:c2"]);
  assert.equal(replay.title, "Recorded");
  assert.equal(replay.generatedAt, 42);
  assert.deepEqual(
    replay.steps.map((step) => `${step.depth}:${step.kind}`),
    ["0:user", "0:tool", "0:subagent-start", "1:assistant", "0:subagent-end", "0:subagent-start", "0:subagent-end"],
  );
  const broken = replay.steps.at(-1) as { unreadable?: boolean; status: string };
  assert.equal(broken.unreadable, true);
  assert.equal(broken.status, "failed");
});

test("a failing subagent list still replays the task; the request title wins", async () => {
  const service = createReplayService({
    tasks: readOnly<ReplayTaskPort>({ getTaskSnapshot: async () => snapshot([{ role: "user", content: "Hi", timestamp: 1 }]) }),
    agent: readOnly<ReplayAgentPort>({
      listSessionSubagents: async () => {
        throw new Error("no subagent index");
      },
    }),
  });
  const replay = await service.getReplay({ workspacePath: "/w", taskId: "t1", title: "Given title" });
  assert.equal(replay.title, "Given title");
  assert.equal(replay.steps.length, 1);
});

test("invalid requests and missing tasks are refused with plain messages", async () => {
  const service = createReplayService({
    tasks: readOnly<ReplayTaskPort>({ getTaskSnapshot: async () => null }),
    agent: readOnly<ReplayAgentPort>({ listSessionSubagents: async () => subagents }),
  });
  await assert.rejects(service.getReplay({ workspacePath: "", taskId: "t1" }), /project folder is required/u);
  await assert.rejects(service.getReplay({ workspacePath: "/w", taskId: "../x" }), /task id is not valid/u);
  await assert.rejects(service.getReplay({ workspacePath: "/w", taskId: "t1" }), /no recorded history/u);
});
