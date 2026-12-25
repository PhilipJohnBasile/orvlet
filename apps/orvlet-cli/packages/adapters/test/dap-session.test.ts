// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/dap-*.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import type { DebugResult } from "@orvlet/contracts";
import type { DapAdapterSpec } from "../src/dap/adapters.ts";
import { DebugSessionManager } from "../src/dap/index.ts";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-dap-adapter.mjs");
const MARKER = `--orvlet-dap-test=${randomUUID()}`;

function fakeAdapter(transport: "stdio" | "tcp"): DapAdapterSpec {
  return {
    name: transport === "tcp" ? "fake-tcp" : "fake",
    kind: "generic",
    source: "user",
    command: process.execPath,
    args: transport === "tcp" ? [FIXTURE, MARKER, "--port", "${port}"] : [FIXTURE, MARKER],
    transport,
    env: {},
    extensions: [".fake"],
    acceptsDirectory: false,
    native: false,
    launchDefaults: {},
    attachDefaults: {},
  };
}

interface Harness {
  root: string;
  logPath: string;
  manager: DebugSessionManager;
  program(name: string, lines: string[]): Promise<string>;
  log(): Promise<string[]>;
  cleanup(): Promise<void>;
}

async function harness(
  transport: "stdio" | "tcp" = "stdio",
  { env: extraEnv, ...extra }: { idleTimeoutMs?: number; env?: Record<string, string> } = {},
): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-dap-"));
  const logPath = join(root, "adapter.log");
  const manager = new DebugSessionManager({
    adapters: [fakeAdapter(transport)],
    env: { ...process.env, FAKE_DAP_LOG: logPath, ...extraEnv },
    firstStopWaitMs: 2_000,
    ...extra,
  });
  return {
    root,
    logPath,
    manager,
    async program(name, lines) {
      const path = join(root, name);
      await writeFile(path, `${lines.join("\n")}\n`);
      return path;
    },
    async log() {
      return (await readFile(logPath, "utf8").catch(() => "")).split("\n").filter(Boolean);
    },
    async cleanup() {
      await manager.release();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function ok<T>(result: DebugResult<T>): T {
  if (result.status !== "ok") assert.fail(`${result.code}: ${result.message}`);
  return result.value;
}

const opts = (timeoutMs = 10_000, signal?: AbortSignal) => ({ timeoutMs, ...(signal ? { signal } : {}) });

function markerProcesses(): string[] {
  const out = execFileSync("ps", ["-ax", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return out.split("\n").filter((line) => line.includes(MARKER) && !line.includes("ps -ax"));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(condition: () => boolean, ms = 3_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return condition();
}

after(async () => {
  assert.ok(await waitUntil(() => markerProcesses().length === 0), `adapter processes left: ${markerProcesses().join("; ")}`);
});

test("launch without breakpoints stops at entry with frames and locals", async () => {
  const h = await harness();
  try {
    const program = await h.program("a.fake", ["x = 1", "print hello", "y = 2"]);
    const snapshot = ok(await h.manager.launch({ program, cwd: h.root, workspaceRoot: h.root }, opts()));
    assert.equal(snapshot.session.state, "stopped");
    assert.equal(snapshot.session.stop?.reason, "entry");
    assert.equal(snapshot.session.stop?.line, 1);
    assert.equal(snapshot.details?.frames[0]?.name, "main");
    assert.equal(snapshot.details?.scopeName, "Locals");
    assert.deepEqual(h.manager.sessions().map((session) => session.id), ["1"]);
  } finally {
    await h.cleanup();
  }
});

test("breakpoints set before launch are sent before configurationDone and hit", async () => {
  const h = await harness();
  try {
    const program = await h.program("b.fake", ["x = 1", "print hello", "x = 5", "y = 7", "z = 9"]);
    const pending = ok(await h.manager.setBreakpoint({ path: program, line: 4 }, opts()));
    assert.equal(pending[0]?.verified, false);
    assert.match(pending[0]?.message ?? "", /pending/u);
    const snapshot = ok(await h.manager.launch({ program, cwd: h.root, workspaceRoot: h.root }, opts()));
    const log = await h.log();
    assert.ok(log.indexOf("setBreakpoints") < log.indexOf("configurationDone"), log.join(","));
    assert.equal(snapshot.session.stop?.reason, "breakpoint");
    assert.equal(snapshot.session.stop?.line, 4);
    assert.deepEqual(
      snapshot.details?.variables.filter((variable) => variable.name === "x").map((variable) => variable.value),
      ["5"],
    );
    assert.match(snapshot.output ?? "", /hello/u);
    const evaluated = ok(await h.manager.evaluate({ expression: "x * 2" }, opts()));
    assert.equal(evaluated.result, "10");
    const stepped = ok(await h.manager.resume({ kind: "next" }, opts()));
    assert.equal(stepped.outcome, "stopped");
    assert.equal(stepped.session.stop?.line, 5);
    const nested = ok(await h.manager.variables({ variablesReference: 12 }, opts()));
    assert.equal(nested[0]?.name, "inner");
    const finished = ok(await h.manager.resume({ kind: "continue" }, opts()));
    assert.equal(finished.outcome, "terminated");
    assert.equal(finished.session.exitCode, 0);
    const output = ok(h.manager.output({}));
    assert.match(output.text, /hello/u);
    assert.equal(ok(h.manager.output({})).text, "");
  } finally {
    await h.cleanup();
  }
});

test("conditions, hit counts and adapter messages on breakpoints", async () => {
  const h = await harness();
  try {
    const program = await h.program("c.fake", ["x = 1", "x = 2", "x = 3", "y = 0", "x = 4", "y = 1", "z = 1"]);
    ok(await h.manager.setBreakpoint({ path: program, line: 4, condition: "x == 3" }, opts()));
    ok(await h.manager.setBreakpoint({ path: program, line: 999 }, opts()));
    const first = ok(await h.manager.launch({ program, cwd: h.root, workspaceRoot: h.root }, opts()));
    assert.equal(first.session.stop?.line, 4);
    const list = ok(await h.manager.setBreakpoint({ path: program, line: 6, hitCondition: "1" }, opts()));
    const missing = list.find((item) => item.line === 999);
    assert.equal(missing?.verified, false);
    assert.equal(missing?.message, "no code at line 999");
    const second = ok(await h.manager.resume({ kind: "continue" }, opts()));
    assert.equal(second.session.stop?.line, 6);
    ok(await h.manager.removeBreakpoint({ path: program, line: 999 }, opts()));
    const removedAgain = await h.manager.removeBreakpoint({ path: program, line: 999 }, opts());
    assert.equal(removedAgain.status, "failed");
  } finally {
    await h.cleanup();
  }
});

test("a continue that does not stop returns running in time; pause stops it", async () => {
  const h = await harness();
  try {
    const program = await h.program("d.fake", ["x = 1", "loop", "x = 2"]);
    ok(await h.manager.launch({ program, cwd: h.root, workspaceRoot: h.root }, opts()));
    const started = Date.now();
    const running = ok(await h.manager.resume({ kind: "continue" }, opts(800)));
    assert.equal(running.outcome, "running");
    assert.ok(Date.now() - started < 3_000);
    const stepWhileRunning = await h.manager.resume({ kind: "next" }, opts());
    assert.equal(stepWhileRunning.status, "failed");
    const paused = ok(await h.manager.pause({}, opts()));
    assert.equal(paused.outcome, "stopped");
    assert.equal(paused.session.stop?.reason, "pause");
  } finally {
    await h.cleanup();
  }
});

test("a step the adapter refuses leaves the program stopped where it was", async () => {
  const h = await harness();
  try {
    const program = await h.program("r.fake", ["x = 1", "y = 2", "z = 3"]);
    ok(await h.manager.launch({ program, cwd: h.root, workspaceRoot: h.root }, opts()));
    const refused = await h.manager.resume({ kind: "next", threadId: 987654 }, opts());
    assert.notEqual(refused.status, "ok");
    const [session] = h.manager.sessions();
    assert.equal(session?.state, "stopped");
    assert.equal(session?.stop?.line, 1);
    const stepped = ok(await h.manager.resume({ kind: "next" }, opts()));
    assert.equal(stepped.session.stop?.line, 2);
  } finally {
    await h.cleanup();
  }
});

test("a second launch while a session is live is refused", async () => {
  const h = await harness();
  try {
    const program = await h.program("e.fake", ["x = 1", "x = 2"]);
    ok(await h.manager.launch({ program, cwd: h.root, workspaceRoot: h.root }, opts()));
    const again = await h.manager.launch({ program, cwd: h.root, workspaceRoot: h.root }, opts());
    assert.equal(again.status, "failed");
    assert.equal(again.status === "failed" && again.code, "busy");
    const missing = await h.manager.launch({ program: join(h.root, "nope.fake"), cwd: h.root, workspaceRoot: h.root }, opts());
    assert.equal(missing.status === "failed" && missing.code, "invalid_request");
  } finally {
    await h.cleanup();
  }
});

test("an adapter crash ends the session with its stderr", async () => {
  const h = await harness();
  try {
    const program = await h.program("f.fake", ["x = 1", "crash", "x = 2"]);
    ok(await h.manager.launch({ program, cwd: h.root, workspaceRoot: h.root }, opts()));
    const result = ok(await h.manager.resume({ kind: "continue" }, opts()));
    assert.equal(result.outcome, "terminated");
    assert.match(result.session.endMessage ?? "", /code 3[\s\S]*crashed on purpose/u);
    const after = await h.manager.threads({}, opts());
    assert.equal(after.status === "failed" && after.code, "no_session");
  } finally {
    await h.cleanup();
  }
});

test("terminate ends the adapter and the program it started", async () => {
  const h = await harness();
  try {
    const program = await h.program("g.fake", ["x = 1", "loop"]);
    ok(await h.manager.launch({ program, cwd: h.root, workspaceRoot: h.root }, opts()));
    const debuggee = Number((await h.log()).find((line) => line.startsWith("debuggee "))?.split(" ")[1]);
    assert.ok(alive(debuggee));
    const ended = ok(await h.manager.terminate(opts()));
    assert.equal(ended[0]?.state, "terminated");
    assert.ok(await waitUntil(() => !alive(debuggee)), "debuggee still running");
    assert.ok(await waitUntil(() => markerProcesses().length === 0), markerProcesses().join("; "));
    const none = await h.manager.terminate(opts());
    assert.equal(none.status === "failed" && none.code, "no_session");
  } finally {
    await h.cleanup();
  }
});

test("cancelling a launch tears the half-started session down", async () => {
  const h = await harness();
  try {
    const program = await h.program("h.fake", ["x = 1", "loop"]);
    const controller = new AbortController();
    const pending = h.manager.launch(
      { program, cwd: h.root, workspaceRoot: h.root, stopOnEntry: false },
      opts(10_000, controller.signal),
    );
    setTimeout(() => controller.abort(), 300);
    const result = await pending;
    assert.equal(result.status === "failed" && result.code, "cancelled");
    assert.equal(h.manager.sessions().length, 0);
    assert.ok(await waitUntil(() => markerProcesses().length === 0), markerProcesses().join("; "));
  } finally {
    await h.cleanup();
  }
});

test("releasing the manager while a launch is starting ends that launch's adapter", async () => {
  const h = await harness("tcp");
  try {
    const program = await h.program("q.fake", ["x = 1", "loop"]);
    // No stop on entry: the launch waits for a first stop that never comes, so it is still in flight.
    const pending = h.manager.launch({ program, cwd: h.root, workspaceRoot: h.root, stopOnEntry: false }, opts());
    assert.ok(await waitUntil(() => existsSync(h.logPath) && readFileSync(h.logPath, "utf8").includes("configurationDone")));
    await h.manager.release();
    const result = await pending;
    assert.notEqual(result.status, "ok");
    assert.equal(h.manager.sessions().length, 0);
    assert.ok(await waitUntil(() => markerProcesses().length === 0), markerProcesses().join("; "));
  } finally {
    await h.cleanup();
  }
});

test("idle sessions and released managers are cleaned up", async () => {
  const idle = await harness("stdio", { idleTimeoutMs: 200 });
  try {
    const program = await idle.program("i.fake", ["x = 1", "loop"]);
    ok(await idle.manager.launch({ program, cwd: idle.root, workspaceRoot: idle.root }, opts()));
    // describe() does not count as activity, unlike an action.
    assert.ok(await waitUntil(() => idle.manager.describe({}) === undefined, 5_000), "idle session kept");
  } finally {
    await idle.cleanup();
  }
  const released = await harness();
  const program = await released.program("j.fake", ["x = 1", "loop"]);
  ok(await released.manager.launch({ program, cwd: released.root, workspaceRoot: released.root }, opts()));
  await released.cleanup();
  assert.ok(await waitUntil(() => markerProcesses().length === 0), markerProcesses().join("; "));
  const afterRelease = await released.manager.threads({}, opts());
  assert.equal(afterRelease.status, "failed");
});

test("TCP adapters connect after a late listen and run child sessions from startDebugging", async () => {
  const h = await harness("tcp");
  try {
    const child = await h.program("child.fake", ["c = 42", "c = 43"]);
    const program = await h.program("k.fake", ["x = 1", `child ${child}`, "loop"]);
    const entry = ok(await h.manager.launch({ program, cwd: h.root, workspaceRoot: h.root }, opts()));
    assert.equal(entry.session.stop?.reason, "entry");
    const resumed = ok(await h.manager.resume({ kind: "continue" }, opts()));
    assert.equal(resumed.outcome, "stopped");
    assert.equal(resumed.session.id, "2");
    assert.equal(resumed.session.parentId, "1");
    assert.equal(resumed.session.program, child);
    assert.deepEqual(h.manager.sessions().find((session) => session.id === "1")?.childIds, ["2"]);
    const step = ok(await h.manager.resume({ kind: "next", sessionId: "2" }, opts()));
    assert.equal(step.session.id, "2");
    assert.equal(ok(await h.manager.evaluate({ expression: "c", sessionId: "2" }, opts())).result, "42");
  } finally {
    await h.cleanup();
  }
});

test("a TCP adapter's stdout is drained, so a debuggee writing to it never blocks", async () => {
  const h = await harness("tcp", { env: { FAKE_DAP_DEBUGGEE_STDOUT_KIB: "512" } });
  try {
    const program = await h.program("o.fake", ["x = 1", "loop"]);
    ok(await h.manager.launch({ program, cwd: h.root, workspaceRoot: h.root }, opts()));
    assert.ok(
      await waitUntil(() => existsSync(h.logPath) && readFileSync(h.logPath, "utf8").includes("debuggee-done"), 8_000),
      "the debuggee blocked writing to the adapter's stdout",
    );
  } finally {
    await h.cleanup();
  }
});
