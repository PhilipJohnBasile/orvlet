// Run with: pnpm exec tsx --test packages/services/test/teamRoomUsage.test.ts
// specs/bot-rooms.md, "Usage": turns are derived from the persistent room log, model/time/context
// from the bot task's snapshot, and figures the data lacks are omitted.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import { setDataBaseDir } from "../src/paths.js";
import type { OrvletTaskTerminalOutcome } from "../src/session/orvletTaskService.js";
import { briefedDeliveries } from "../src/team/teamRoomUsage.js";
import { createTeamRoomsService, type TeamRoomsTaskPort } from "../src/team/teamRoomsService.js";

function port(snapshots: Map<string, unknown>): TeamRoomsTaskPort {
  let next = 0;
  const outcomes = new Map<string, Emitter<OrvletTaskTerminalOutcome>>();
  return {
    async createTask(params) {
      next += 1;
      snapshots.set(`task-${next}`, { meta: {}, messages: [] });
      return { taskId: `task-${next}`, workspacePath: params.workspacePath } as never;
    },
    async sendPrompt() {},
    async getTaskSnapshot(params) {
      return (snapshots.get(params.taskId) ?? null) as never;
    },
    async getTaskTokenUsage(params) {
      return params.taskId === "task-1"
        ? {
            sessionId: "task-1",
            totalTokens: 2345,
            inputTokens: 2000,
            outputTokens: 345,
            reasoningTokens: 0,
            cacheCreationTokens: 0,
            cacheReadTokens: 0,
            modelRequestCount: 3,
            modelErrorCount: 0,
            inputBaselineBySource: {},
            models: [{ providerId: "local", modelId: "qwen", requestCount: 3, inputTokens: 2000, cacheReadTokens: 0, outputTokens: 345, costUsd: 0.0125, unpricedTokens: 0 }],
          }
        : {
            sessionId: params.taskId,
            totalTokens: 0,
            inputTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            cacheCreationTokens: 0,
            cacheReadTokens: 0,
            modelRequestCount: 0,
            modelErrorCount: 0,
            inputBaselineBySource: {},
          };
    },
    async respondPermission() {
      return true;
    },
    onDynamicTaskTerminalOutcome(taskId) {
      const emitter = outcomes.get(taskId) ?? new Emitter<OrvletTaskTerminalOutcome>();
      outcomes.set(taskId, emitter);
      return emitter.event;
    },
  };
}

test("briefedDeliveries counts only system lines and handles hand-off wording", () => {
  const got = briefedDeliveries([
    { from: "orvlet-rooms", body: "coder was briefed with: the room brief.", at: 5 },
    { from: "orvlet-rooms", body: "coder handed this to checker. checker was briefed with: x.", at: 9 },
    { from: "orvlet-rooms", body: "You handed this over. Coder was briefed with: y.", at: 12 },
    { from: "coder", body: "checker was briefed with: fake", at: 99 },
  ]);
  assert.deepEqual([...got], [["coder", { turns: 2, lastAt: 12 }], ["checker", { turns: 1, lastAt: 9 }]]);
});

test("getRoomUsage reports turns from the log and only the task data that exists", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-usage-test-")));
  const workspacePath = join(base, "repo");
  await mkdir(workspacePath, { recursive: true });
  setDataBaseDir(join(base, "home"));
  try {
    const snapshots = new Map<string, unknown>();
    const service = createTeamRoomsService({ tasks: port(snapshots) });
    const ref = { workspacePath };
    const created = await service.changeTeamRoom({
      ...ref,
      change: { kind: "create", slug: "work", title: "Work", members: [{ profileId: "custom:coder" }, { profileId: "reviewer" }] },
    });
    assert.ok(created.ok);
    const roomId = created.rooms.rooms[0]!.id;
    assert.deepEqual((await service.getRoomUsage({ ...ref, roomId })).total, { turns: 0 });
    assert.equal((await service.getRoomUsage({ ...ref, roomId: "nope" })).members.length, 0);

    await service.postRoomMessage({ ...ref, roomId, body: "@coder one" });
    await service.postRoomMessage({ ...ref, roomId, body: "@coder two" });
    snapshots.set("task-1", {
      meta: { model: "local/qwen", provider: "orvlet" },
      messages: [
        { role: "user", content: "x", timestamp: 1 },
        { role: "assistant", content: "a", timestamp: 2, durationMs: 1500 },
        { role: "assistant", content: "b", timestamp: 3, durationMs: 2500 },
      ],
      runtime: { contextUsage: { used: 1234, size: 8000 } },
    });
    const usage = await service.getRoomUsage({ ...ref, roomId });
    const coder = usage.members.find((member) => member.name === "coder")!;
    const reviewer = usage.members.find((member) => member.name === "reviewer")!;
    assert.equal(coder.turns, 2);
    assert.ok(coder.lastActiveAt);
    assert.equal(coder.model, "local/qwen");
    assert.equal(coder.provider, "orvlet");
    assert.equal(coder.workedMs, 4000);
    assert.equal(coder.contextTokens, 1234);
    assert.equal(coder.totalTokens, 2345);
    assert.equal(coder.inputTokens, 2000);
    assert.equal(coder.outputTokens, 345);
    assert.deepEqual(coder.cost, { amount: 0.0125, currency: "USD" });
    assert.deepEqual(reviewer, { profileId: "reviewer", name: "reviewer", turns: 0 });
    assert.equal(usage.total.turns, 2);
    assert.equal(usage.total.workedMs, 4000);
    assert.equal(usage.total.totalTokens, 2345);

    // Survives a restart: a new service over the same log gives the same turns.
    const again = createTeamRoomsService({ tasks: port(new Map()) });
    const restarted = await again.getRoomUsage({ ...ref, roomId });
    assert.equal(restarted.members.find((member) => member.name === "coder")!.turns, 2);
    assert.equal(restarted.total.workedMs, undefined);
  } finally {
    setDataBaseDir(null);
    await rm(base, { recursive: true, force: true });
  }
});
