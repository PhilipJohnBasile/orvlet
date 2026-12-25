import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createTaskProcessMonitor } from "../src/terminal/taskProcessMonitor.ts";

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("real ps: a task-owned process is listed with its owner, stopped with SIGTERM, and others are refused", async () => {
  const task = spawn(process.execPath, ["-e", "setTimeout(() => {}, 300000)"], { env: { ...process.env, ORVLET_SESSION_ID: "task-real-1" }, stdio: "ignore" });
  const stranger = spawn(process.execPath, ["-e", "setTimeout(() => {}, 300000)"], { stdio: "ignore", env: { PATH: process.env.PATH ?? "" } });
  try {
    const monitor = createTaskProcessMonitor({ terminals: () => [] });
    await delay(300);
    const list = await monitor.list();
    const mine = list.find((p) => p.pid === task.pid);
    assert.ok(mine, "the task's process is listed");
    assert.deepEqual(mine!.owner, { kind: "task", taskId: "task-real-1" });
    assert.ok(mine!.command.includes("setTimeout"));
    assert.equal(list.some((p) => p.pid === stranger.pid), false, "an unrelated process is not listed");
    const refused = await monitor.stop({ pid: stranger.pid!, startedAt: mine!.startedAt, signal: "SIGTERM" });
    assert.equal(refused.stopped, false);
    assert.ok(alive(stranger.pid!), "the unrelated process is untouched");
    const wrongStart = await monitor.stop({ pid: task.pid!, startedAt: "Mon Jan 1 00:00:00 2001", signal: "SIGTERM" });
    assert.equal(wrongStart.stopped, false);
    assert.ok(alive(task.pid!), "a reused-pid guard refuses a wrong start time");
    const stopped = await monitor.stop({ pid: task.pid!, startedAt: mine!.startedAt, signal: "SIGTERM" });
    assert.equal(stopped.stopped, true);
    await new Promise((resolve) => task.once("exit", resolve));
    assert.equal(alive(task.pid!), false);
  } finally {
    task.kill("SIGKILL");
    stranger.kill("SIGKILL");
  }
});
