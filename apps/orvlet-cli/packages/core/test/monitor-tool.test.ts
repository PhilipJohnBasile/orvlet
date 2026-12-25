// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/monitor-tool.test.ts
// Monitor (specs/monitor-tool.md) over a real background command: the Bash tool starts a real
// child process through the Node execution adapter, Monitor watches its output file, and each
// reported line reaches the session as a task notification (the path that wakes the agent).
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SessionId } from "@orvlet/contracts";
import { NodeExecutionAdapter } from "../../adapters/src/exec/node-execution-adapter.ts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { PermissionService } from "../src/permission/service.ts";
import { InMemoryRuntimeTaskRegistry } from "../src/runtime-task/registry.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";
import { activeMonitorCount, monitorToolEntry, stopSessionMonitors } from "../src/tool/handlers/monitor.ts";
import {
  checkMonitorPattern,
  findExistingMatch,
  formatMonitorNotification,
  startMonitorWatch,
} from "../src/tool/handlers/monitor-watch.ts";
import { appendFile, writeFile } from "node:fs/promises";
import { taskStopToolEntry } from "../src/tool/handlers/task-stop.ts";
import { createToolRegistry } from "../src/tool/registry.ts";

interface Notice {
  taskId?: string;
  text: string;
  toolName?: string;
  at: number;
}

async function withRuntime(run: (h: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const h = await setup();
  try {
    await run(h);
  } finally {
    stopSessionMonitors("session");
    await h.exec.close();
    await rm(h.root, { recursive: true, force: true });
    await rm(h.scratch, { recursive: true, force: true });
  }
}

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-monitor-")));
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-monitor-exec-"));
  const exec = new NodeExecutionAdapter({
    outputRootDir: join(scratch, "exec"),
    commandSandbox: { settingsPath: join(scratch, "sandbox.json") },
  });
  const notices: Notice[] = [];
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const registry = createToolRegistry();
  for (const entry of [bashToolEntry, monitorToolEntry, taskStopToolEntry]) registry.register(entry);
  const runtimeTaskRegistry = new InMemoryRuntimeTaskRegistry();
  const executor = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "Approved once" }) },
    emitEvent: async (event) => {
      events.push({ type: String(event.type), payload: event.payload as Record<string, unknown> });
    },
    enqueueBackgroundTaskNotification: (notification) => {
      notices.push({ ...notification, at: Date.now() });
      return undefined;
    },
    logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined } as never,
    sessionId: "session" as SessionId,
    workingDirectory: root,
    workspaceRoot: root,
    mode: "yolo",
    executionPort: exec,
    fileSystemPort: new NodeFileSystemAdapter(),
    runtimeTaskRegistry,
  });
  let id = 0;
  const call = async (name: string, input: unknown) => {
    id += 1;
    return executor.execute({ id: `call_${id}`, name, input });
  };
  return { root, scratch, exec, notices, events, runtimeTaskRegistry, call };
}

async function startBackground(h: Awaited<ReturnType<typeof setup>>, command: string): Promise<string> {
  const result = await h.call("Bash", { command, run_in_background: true, description: "test command" });
  assert.equal(result.success, true, `Bash started: ${result.error?.message ?? ""}`);
  const tasks = Object.values(h.runtimeTaskRegistry.all()).filter((task) => task.type === "local_bash");
  assert.equal(tasks.length > 0, true, "the background command is registered");
  return tasks[tasks.length - 1]!.taskId;
}

async function waitFor(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const monitorNotices = (h: { notices: Notice[] }) => h.notices.filter((notice) => notice.toolName === "Monitor");

test("filtered lines of a real command arrive as notifications, and until wakes the agent and stops", async () => {
  await withRuntime(async (h) => {
    const taskId = await startBackground(
      h,
      "echo boot; sleep 1; for i in 1 2 3; do echo \"build step $i\"; echo noise; sleep 0.2; done; echo 'Server READY on 4000'; sleep 30",
    );
    const started = await h.call("Monitor", { task_id: taskId, filter: "^build step", until: "READY" });
    assert.equal(started.success, true, started.error?.message);
    assert.equal((started.output as { status: string }).status, "monitoring");
    assert.match(String(started.modelContent), /a notification wakes you/u);

    await waitFor(() => monitorNotices(h).some((notice) => notice.text.includes("<event>matched</event>")));
    const texts = monitorNotices(h).map((notice) => notice.text);
    const all = texts.join("\n");
    assert.match(all, /build step 1/u);
    assert.match(all, /build step 3/u);
    assert.doesNotMatch(all, /noise/u, "lines outside the filter are not reported");
    assert.doesNotMatch(all, /boot/u, "output from before the call is not reported");
    const last = texts[texts.length - 1]!;
    assert.match(last, /<event>matched<\/event>/u);
    assert.match(last, /<matched-line>Server READY on 4000<\/matched-line>/u);
    assert.equal(monitorNotices(h).every((notice) => notice.taskId === taskId), true);
    // Bounded rate: line notifications are at least two seconds apart (the match itself is immediate).
    const lineNotices = monitorNotices(h).filter((notice) => notice.text.includes("<event>lines</event>"));
    for (let index = 1; index < lineNotices.length; index += 1) {
      assert.ok(lineNotices[index]!.at - lineNotices[index - 1]!.at >= 1_900, "line notifications are rate limited");
    }
    await waitFor(() => activeMonitorCount("session") === 0);
    const count = monitorNotices(h).length;
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(monitorNotices(h).length, count, "nothing more after the monitor stopped");
    // The command itself keeps running.
    assert.equal(h.runtimeTaskRegistry.get(taskId)?.status, "running");
  });
});

test("a monitor is listed as its own background task from start to stop (Background tasks pane)", async () => {
  await withRuntime(async (h) => {
    const taskId = await startBackground(h, "echo go; sleep 0.3; echo 'ready now'; sleep 30");
    const monitorEvents = () =>
      h.events.filter((event) => (event.payload as { taskKind?: string }).taskKind === "monitor");
    const result = await h.call("Monitor", { task_id: taskId, until: "ready now" });
    assert.equal(result.success, true, result.error?.message);
    const monitorId = (result.output as { monitor_id: string }).monitor_id;
    const started = monitorEvents()[0]!;
    assert.equal(started.type, "background_task_started");
    assert.equal(started.payload.taskId, monitorId);
    assert.equal(started.payload.status, "running");
    assert.equal(started.payload.toolName, "Monitor");
    assert.equal(started.payload.cancellable, false);
    assert.match(String(started.payload.description), /^Monitor /u);
    await waitFor(() => monitorEvents().some((event) => event.type === "background_task_completed"));
    const completed = monitorEvents().find((event) => event.type === "background_task_completed")!;
    assert.equal(completed.payload.taskId, monitorId);
    assert.equal(completed.payload.status, "completed");
    // The command is untouched and keeps its own entry.
    assert.equal(h.runtimeTaskRegistry.get(taskId)?.status, "running");
  });
});

test("an until line already in the output returns at once without monitoring", async () => {
  await withRuntime(async (h) => {
    const taskId = await startBackground(h, "echo 'listening on 8080'; sleep 30");
    await new Promise((resolve) => setTimeout(resolve, 500));
    const result = await h.call("Monitor", { task_id: taskId, until: "listening" });
    assert.equal(result.success, true, result.error?.message);
    assert.equal((result.output as { status: string }).status, "already_matched");
    assert.equal((result.output as { matched_line?: string }).matched_line, "listening on 8080");
    assert.equal(activeMonitorCount("session"), 0);
  });
});

test("the monitor stops when the command ends, and max_lines bounds what it reports", async () => {
  await withRuntime(async (h) => {
    const taskId = await startBackground(h, "sleep 0.5; for i in $(seq 1 40); do echo \"row $i\"; done; sleep 0.5; echo done");
    const result = await h.call("Monitor", { task_id: taskId, filter: "^row", max_lines: 5 });
    assert.equal(result.success, true, result.error?.message);
    await waitFor(() => monitorNotices(h).some((notice) => /<event>(limit|task_finished)<\/event>/u.test(notice.text)));
    const all = monitorNotices(h).map((notice) => notice.text).join("\n");
    assert.match(all, /<event>limit<\/event>/u);
    assert.match(all, /row 5\b/u);
    assert.doesNotMatch(all, /row 6\b/u);

    const second = await startBackground(h, "sleep 0.4; echo last line without newline | tr -d '\\n'");
    const watching = await h.call("Monitor", { task_id: second });
    assert.equal(watching.success, true, watching.error?.message);
    await waitFor(() => monitorNotices(h).some((notice) => notice.text.includes("<event>task_finished</event>")));
    const finished = monitorNotices(h).find((notice) => notice.text.includes("<event>task_finished</event>"))!;
    assert.match(finished.text, /last line without newline/u);
    assert.match(finished.text, /Its completion notification follows/u);
  });
});

test("refusals: unknown task, invalid pattern, finished command", async () => {
  await withRuntime(async (h) => {
    const unknown = await h.call("Monitor", { task_id: "nope" });
    assert.equal(unknown.success, false);
    assert.match(unknown.error?.message ?? "", /No background command found/u);
    const taskId = await startBackground(h, "echo hi");
    const bad = await h.call("Monitor", { task_id: taskId, until: "(" });
    assert.equal(bad.success, false);
    assert.match(bad.error?.message ?? "", /until is not a valid regular expression/u);
    await waitFor(() => h.runtimeTaskRegistry.get(taskId)?.status !== "running");
    const finished = await h.call("Monitor", { task_id: taskId });
    assert.equal(finished.success, true);
    assert.equal((finished.output as { status: string }).status, "task_finished");
  });
});

test("notification text escapes output and clips long lines", () => {
  const text = formatMonitorNotification({
    monitorId: "m",
    taskId: "t",
    event: "lines",
    lines: ["<script>&", "x".repeat(900)],
    omitted: 3,
    skippedBytes: 0,
  });
  assert.match(text, /&lt;script&gt;&amp;/u);
  assert.ok(!text.includes("x".repeat(600)));
  assert.match(text, /3 more matching line\(s\) were not listed/u);
});

test("patterns that can backtrack catastrophically are refused before anything runs", async () => {
  for (const safe of ["ready", "listening on port \\d+", "error.*failed", "^(WARN|ERROR) ", "[a-z]+-\\d{2,}", "a{2,5}b", "(ab)+c"]) {
    assert.equal(checkMonitorPattern(safe), null, safe);
  }
  for (const [risky, reason] of [
    ["(a+)+$", /repeated group contains a repetition/u],
    ["(a|aa)*b", /repeated group contains a repetition or an alternative/u],
    ["(\\w+\\s?)*$", /repeated group/u],
    ["((ab)*c)+", /repeated group/u],
    ["(x+x+)+y", /repeated group/u],
    ["(.)\\1", /backreferences/u],
    [".*a.*b.*c", /more than 2 unbounded repetitions/u],
    ["x".repeat(301), /longer than 300/u],
  ] as const) {
    assert.match(checkMonitorPattern(risky) ?? "", reason, risky);
  }
  await withRuntime(async (h) => {
    const taskId = await startBackground(h, "sleep 2");
    const refused = await h.call("Monitor", { task_id: taskId, filter: "(a+)+$" });
    assert.equal(refused.success, false);
    assert.match(refused.error?.message ?? "", /filter is refused: a repeated group/u);
  });
});

// The three patterns of the review: bounded repetition of a repeating or alternating group. They hang
// a synchronous RegExp.test for many seconds on these inputs.
const HANGING: Array<[RegExp, string]> = [
  [/(a|aa){1,60}$/u, `${"a".repeat(60)}!`],
  [/(.*){12}x/u, "y".repeat(60)],
  [/(\w+\s?){1,30}$/u, `${"word ".repeat(12)}!`],
];

test("the static check refuses bounded repetition of repeating or alternating groups", () => {
  for (const [pattern] of HANGING) {
    assert.match(checkMonitorPattern(pattern.source) ?? "", /repeated group contains a repetition or an alternative/u, pattern.source);
  }
  assert.equal(checkMonitorPattern("(ab){2,4}c"), null, "a repeated group without inner repetition is fine");
  assert.equal(checkMonitorPattern("(WARN|ERROR)?:"), null, "an optional alternation is fine");
});

test("a pattern that hangs stops only its monitor; the agent stays responsive", { timeout: 60_000 }, async () => {
  for (const [pattern, line] of HANGING) {
    const dir = await mkdtemp(join(tmpdir(), "orvlet-monitor-slow-"));
    const file = join(dir, "out.log");
    await writeFile(file, "");
    const notes: string[] = [];
    let ticks = 0;
    const ticker = setInterval(() => (ticks += 1), 50);
    const started = Date.now();
    // Bypasses the static check on purpose: the worker's time limit is the last line of defense.
    const handle = startMonitorWatch({
      monitorId: "m1",
      taskId: "t1",
      filter: pattern,
      maxLines: 50,
      timeoutMs: 60_000,
      startOffsets: new Map([[file, 0]]),
      readTask: async () => ({ status: "running", files: [file] }),
      notify: (text) => notes.push(text),
      pollIntervalMs: 20,
      matchTimeoutMs: 500,
    });
    await appendFile(file, `${line}\n`);
    let stillRunning: ReturnType<typeof setTimeout> | undefined;
    const reason = await Promise.race([handle.done, new Promise((r) => (stillRunning = setTimeout(() => r("still running"), 10_000)))]);
    clearTimeout(stillRunning);
    clearInterval(ticker);
    handle.stop();
    await rm(dir, { recursive: true, force: true });
    assert.equal(reason, "slow_pattern", pattern.source);
    assert.ok(Date.now() - started < 5_000, `${pattern.source} stopped within seconds`);
    assert.ok(ticks >= 5, `${pattern.source}: the agent's event loop kept running (${ticks} ticks)`);
    assert.match(notes.at(-1) ?? "", /Matching the pattern took longer than 1 s on this output/u);
  }
});

test("the existing-output scan has the same time limit", { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-monitor-existing-"));
  const file = join(dir, "out.log");
  await writeFile(file, `${"a".repeat(60)}!\nready\n`);
  let ticks = 0;
  const ticker = setInterval(() => (ticks += 1), 50);
  const started = Date.now();
  const slow = await findExistingMatch([file], /(a|aa){1,60}$/u, 500);
  clearInterval(ticker);
  assert.equal(slow, "slow");
  assert.ok(Date.now() - started < 5_000);
  assert.ok(ticks >= 5, "the event loop kept running");
  assert.equal(await findExistingMatch([file], /^ready$/u), "ready");
  await rm(dir, { recursive: true, force: true });
});
