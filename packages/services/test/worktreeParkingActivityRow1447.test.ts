import assert from "node:assert/strict";
import test from "node:test";
import type { EnvironmentRunSnapshot } from "@orvlet/shared";
import { createWorktreeParkingActivityReader } from "../src/git/worktreeParkingActivity.js";

test("activity admission blocks every live runtime including temporary/deferred work, and exact-identity jobs", async () => {
  let requested: unknown;
  let live = false;
  let runs: EnvironmentRunSnapshot[] = [];
  let terminals: Array<{ workspaceKey: string; cwd: string }> = [];
  let background = { supported: true, running: 0, otherVersion: false };
  const read = createWorktreeParkingActivityReader({
    async hasLiveRuntime(target) { requested = target; return live; },
    async listEnvironmentRuns() { return runs; }, listTerminals: () => terminals,
    async backgroundTerminals() { return background; },
  });
  const target = { workspacePath: "/same/path", workspaceIdentity: "remote:a" };
  assert.equal((await read(target)).busy, false); assert.deepEqual(requested, target);
  live = true; assert.equal((await read(target)).busy, true); live = false;
  runs = [{ workspaceKey: "remote:a", cwd: "/other", status: "running" } as EnvironmentRunSnapshot];
  assert.equal((await read(target)).busy, true);
  runs = [{ workspaceKey: "remote:b", cwd: "/same/path", status: "running" } as EnvironmentRunSnapshot];
  assert.equal((await read(target)).busy, false); runs = [];
  terminals = [{ workspaceKey: "remote:a", cwd: "/other" }]; assert.equal((await read(target)).busy, true);
  terminals = []; background = { supported: true, running: 1, otherVersion: false }; assert.equal((await read(target)).busy, true);
  background = { supported: true, running: 0, otherVersion: true }; assert.equal((await read(target)).busy, true);
});

test("runtime activity authority failure remains an admission error", async () => {
  const read = createWorktreeParkingActivityReader({
    async hasLiveRuntime() { throw new Error("unavailable"); }, async listEnvironmentRuns() { return []; },
    listTerminals: () => [], async backgroundTerminals() { return { supported: false, running: 0 }; },
  });
  await assert.rejects(read({ workspacePath: "/checkout" }), /unavailable/u);
});
