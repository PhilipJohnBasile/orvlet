// Run and Debug workbench (specs/debug-workbench.md): the Local Host service driven end to end with
// the real built-in Node adapter (a real `node --inspect-brk` child), and with the real debugpy
// adapter when `import debugpy` works on this machine.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DebugWorkbenchSnapshot, DebugWorkspace } from "../packages/shared/src/debug-workbench.js";
import { debugWorkbenchSnapshotSchema } from "../packages/shared/src/debug-workbench.js";
import { createDebugWorkbenchService, type DebugWorkbenchServiceImpl } from "../packages/services/src/debug-workbench/debugWorkbenchService.js";
import { detectDebugAdapters } from "../packages/services/src/debug-workbench/debugAdapters.js";
import { workbenchEnvironment } from "../packages/services/src/debug-workbench/workbenchPolicy.js";

/** A trusted folder, and the default environment policy without reading any user settings. */
const TRUSTED = { isFolderTrusted: async () => true, environment: async () => workbenchEnvironment(process.env, undefined) };

const PROGRAM = `function total(items) {
  let sum = 0;
  for (const item of items) {
    sum += item;
  }
  return sum;
}
const cart = { owner: "ada", items: [3, 4] };
console.log("loading cart");
const result = total(cart.items);
console.log("result", result);
`;

const TS_PROGRAM = `interface Point { x: number; y: number }
function length(point: Point): number {
  const squared = point.x * point.x + point.y * point.y;
  return Math.sqrt(squared);
}
console.log(length({ x: 3, y: 4 }));
`;

async function fixture(): Promise<{ root: string; data: string; cleanup(): Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-debug-ws-"));
  const data = await mkdtemp(join(tmpdir(), "orvlet-debug-data-"));
  await writeFile(join(root, "cart.js"), PROGRAM);
  await writeFile(join(root, "point.ts"), TS_PROGRAM);
  await writeFile(
    join(root, "cart.py"),
    ["def total(items):", "    s = 0", "    for i in items:", "        s += i", "    return s", "", "print('result', total([3, 4]))", ""].join("\n"),
  );
  return {
    root,
    data,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
      await rm(data, { recursive: true, force: true });
    },
  };
}

/** Collects validated snapshots and waits for one that matches. */
function watch(service: DebugWorkbenchServiceImpl, key: string) {
  const snapshots: DebugWorkbenchSnapshot[] = [];
  const waiters = new Set<() => void>();
  const subscription = service.onDynamicState(key)((snapshot) => {
    snapshots.push(debugWorkbenchSnapshotSchema.parse(snapshot));
    for (const waiter of waiters) waiter();
  });
  return {
    latest: () => snapshots[snapshots.length - 1],
    async until(predicate: (snapshot: DebugWorkbenchSnapshot) => boolean, what: string, timeoutMs = 15_000): Promise<DebugWorkbenchSnapshot> {
      const found = snapshots.findLast(predicate);
      if (found && found === snapshots[snapshots.length - 1]) return found;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`Timed out waiting for ${what}; last snapshot: ${JSON.stringify(snapshots[snapshots.length - 1])}`));
        }, timeoutMs);
        const check = () => {
          const last = snapshots[snapshots.length - 1];
          if (last && predicate(last)) {
            clearTimeout(timer);
            waiters.delete(check);
            resolve(last);
          }
        };
        waiters.add(check);
        check();
      });
    },
    dispose: () => subscription.dispose(),
  };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function inspectorChildren(marker: string): number[] {
  try {
    const out = execFileSync("pgrep", ["-f", marker], { encoding: "utf8" });
    return out.split("\n").filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

test("Node: a gutter breakpoint binds, stops with frames, variables, step, evaluate, output and exit", { timeout: 60_000 }, async () => {
  const { root, data, cleanup } = await fixture();
  const service = createDebugWorkbenchService({ dataRoot: () => data, ...TRUSTED });
  const workspace: DebugWorkspace = { workspacePath: root };
  const events = watch(service, root);
  try {
    const adapters = await service.listAdapters();
    assert.ok(adapters.some((adapter) => adapter.name === "node"), "node is detected");

    await service.toggleBreakpoint({ workspace, path: join(root, "cart.js"), line: 4 });
    let snapshot = await events.until((value) => value.breakpoints.length === 1, "the breakpoint");
    assert.equal(snapshot.breakpoints[0]?.verified, undefined, "not bound without a session");

    const { sessionId } = await service.launch({ workspace, program: "cart.js" });
    snapshot = await events.until((value) => value.session?.state === "stopped" && (value.session.frames.length ?? 0) > 0, "the stop");
    const session = snapshot.session!;
    assert.equal(session.owner, "user");
    assert.equal(session.stop?.reason, "breakpoint");
    assert.equal(session.frames[0]?.name, "total");
    assert.equal(session.frames[0]?.path, join(root, "cart.js"));
    assert.equal(session.frames[0]?.line, 4);
    assert.ok(session.frames.some((frame) => frame.line === 10), "the caller frame is listed");
    assert.equal(snapshot.breakpoints[0]?.verified, true, "bound by the adapter");
    assert.match(session.output, /loading cart/u);

    const scopes = await service.scopes({ workspace, sessionId, frameId: session.frames[0]!.id });
    // `item` lives in the loop's block scope, the rest in the function's local scope.
    assert.deepEqual(
      scopes.filter((scope) => !scope.expensive).map((scope) => scope.name).slice(0, 2),
      ["Block", "Local"],
    );
    const locals = (
      await Promise.all(
        scopes.filter((scope) => !scope.expensive).map((scope) => service.variables({ workspace, sessionId, variablesReference: scope.variablesReference })),
      )
    ).flat();
    const byName = new Map(locals.map((variable) => [variable.name, variable]));
    assert.equal(byName.get("sum")?.value, "0");
    assert.equal(byName.get("item")?.value, "3");
    assert.equal(byName.get("items")?.value, "[3, 4]");
    assert.ok((byName.get("items")?.variablesReference ?? 0) > 0, "arrays can be expanded");
    const elements = await service.variables({ workspace, sessionId, variablesReference: byName.get("items")!.variablesReference });
    assert.deepEqual(
      elements.filter((variable) => /^\d+$/u.test(variable.name)).map((variable) => variable.value),
      ["3", "4"],
    );

    const evaluated = await service.evaluate({ workspace, sessionId, expression: "items.length * 10", frameId: session.frames[0]!.id });
    assert.equal(evaluated.result, "20");
    await assert.rejects(service.evaluate({ workspace, sessionId, expression: "missingName.x", frameId: 0 }), /missingName/u);

    // Step over leaves line 4 and stops on the loop again.
    await service.control({ workspace, sessionId, action: "stepOver" });
    snapshot = await events.until((value) => value.session?.state === "stopped" && value.session.stop?.reason === "step" && value.session.frames.length > 0, "the step");
    assert.notEqual(snapshot.session?.frames[0]?.line, 4);

    // Remove the breakpoint while paused; continue runs to the end.
    await service.toggleBreakpoint({ workspace, path: join(root, "cart.js"), line: 4 });
    await service.control({ workspace, sessionId, action: "continue" });
    snapshot = await events.until((value) => value.session?.state === "ended", "the end");
    assert.equal(snapshot.session?.exitCode, 0);
    assert.match(snapshot.session?.output ?? "", /result 7/u);
    assert.doesNotMatch(snapshot.session?.output ?? "", /Debugger listening|Waiting for the debugger/u, "the inspector banner is hidden");

    // A stale session id is refused; clearing removes the ended session.
    await assert.rejects(service.control({ workspace, sessionId: "old", action: "continue" }), /has ended/u);
    await service.clearEnded({ workspace });
    snapshot = await events.until((value) => value.session === null, "the cleared session");
  } finally {
    events.dispose();
    await service.disposeAllAndWait();
    await cleanup();
  }
});

test("Node: TypeScript through type stripping, stop on entry, conditional breakpoint, pause and stop kill the program", { timeout: 60_000 }, async () => {
  const { root, data, cleanup } = await fixture();
  const loop = join(root, "loop.mjs");
  await writeFile(loop, "let ticks = 0;\nsetInterval(() => {\n  ticks += 1;\n}, 5);\n");
  const service = createDebugWorkbenchService({ dataRoot: () => data, ...TRUSTED });
  const workspace: DebugWorkspace = { workspacePath: root };
  const events = watch(service, root);
  try {
    await service.setBreakpointCondition({ workspace, path: join(root, "point.ts"), line: 3, condition: "point.x > 1" });
    const first = await service.launch({ workspace, program: "point.ts", stopOnEntry: true });
    let snapshot = await events.until((value) => value.session?.state === "stopped" && value.session.frames.length > 0, "the entry stop");
    assert.equal(snapshot.session?.stop?.reason, "entry");
    await service.control({ workspace, sessionId: first.sessionId, action: "continue" });
    snapshot = await events.until((value) => value.session?.stop?.reason === "breakpoint" && value.session.frames.length > 0, "the conditional stop");
    assert.equal(snapshot.session?.frames[0]?.name, "length");
    assert.equal(snapshot.session?.frames[0]?.line, 3);
    await assert.rejects(service.launch({ workspace, program: "cart.js" }), /already running/u);
    await service.stop({ workspace, sessionId: first.sessionId });
    snapshot = await events.until((value) => value.session?.state === "ended", "the stopped session");

    const second = await service.launch({ workspace, program: "loop.mjs" });
    await events.until((value) => value.session?.id === second.sessionId && value.session.state === "running", "running");
    const pids = inspectorChildren(loop);
    assert.ok(pids.length > 0, "the debuggee runs");
    await service.control({ workspace, sessionId: second.sessionId, action: "pause" });
    snapshot = await events.until((value) => value.session?.state === "stopped" && value.session.frames.length > 0, "the pause");
    assert.equal(snapshot.session?.stop?.reason, "pause");
    await service.stop({ workspace, sessionId: second.sessionId });
    await events.until((value) => value.session?.state === "ended", "the end");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(pids.filter(processAlive), [], "stop ends the program's process group");
  } finally {
    events.dispose();
    await service.disposeAllAndWait();
    await cleanup();
  }
});

test("Node: attach to an inspector port on this Mac, and refuse other hosts", { timeout: 60_000 }, async () => {
  const { root, data, cleanup } = await fixture();
  const service = createDebugWorkbenchService({ dataRoot: () => data, ...TRUSTED });
  const workspace: DebugWorkspace = { workspacePath: root };
  const events = watch(service, root);
  const { spawn } = await import("node:child_process");
  const server = join(root, "server.mjs");
  await writeFile(server, "let n = 0;\nsetInterval(() => {\n  n += 1;\n  if (n % 50 === 0) console.log('tick', n);\n}, 10);\n");
  const child = spawn(process.execPath, ["--inspect=127.0.0.1:0", server], { stdio: ["ignore", "ignore", "pipe"] });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      let text = "";
      child.stderr!.on("data", (chunk: Buffer) => {
        text += chunk.toString();
        const match = /ws:\/\/127\.0\.0\.1:(\d+)\//u.exec(text);
        if (match) resolve(Number(match[1]));
      });
      child.once("exit", () => reject(new Error("the server exited")));
    });
    await assert.rejects(service.attach({ workspace, adapter: "node", host: "example.com", port }), /this Mac/u);
    await service.toggleBreakpoint({ workspace, path: server, line: 3 });
    const { sessionId } = await service.attach({ workspace, adapter: "node", port });
    const snapshot = await events.until((value) => value.session?.stop?.reason === "breakpoint" && value.session.frames.length > 0, "the attached stop");
    assert.equal(snapshot.session?.kind, "attach");
    assert.equal(snapshot.session?.frames[0]?.line, 3);
    await service.stop({ workspace, sessionId });
    await events.until((value) => value.session?.state === "ended", "detached");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(processAlive(child.pid!), true, "detaching leaves an attached program running");
  } finally {
    child.kill("SIGKILL");
    events.dispose();
    await service.disposeAllAndWait();
    await cleanup();
  }
});

test("breakpoints persist per workspace key and stay separate for the same path with another identity", { timeout: 30_000 }, async () => {
  const { root, data, cleanup } = await fixture();
  try {
    const first = createDebugWorkbenchService({ dataRoot: () => data, ...TRUSTED, detection: { searchDirectories: [], probeDebugpy: async () => false } });
    const local: DebugWorkspace = { workspacePath: root };
    const remoteLike: DebugWorkspace = { workspacePath: root, workspaceIdentity: "ssh://build-box/project" };
    await first.toggleBreakpoint({ workspace: local, path: "cart.js", line: 2 });
    await first.setBreakpointCondition({ workspace: local, path: "cart.js", line: 5, condition: "sum > 3" });
    await first.toggleBreakpoint({ workspace: remoteLike, path: "cart.js", line: 9 });
    await assert.rejects(first.toggleBreakpoint({ workspace: local, path: "../outside.js", line: 1 }), /this workspace/u);
    await first.disposeAllAndWait();
    const saved = JSON.parse(await readFile(join(data, "debug-workbench", "breakpoints.json"), "utf8")) as { workspaces: Record<string, unknown[]> };
    assert.equal(saved.workspaces[root]?.length, 2);
    assert.equal(saved.workspaces["ssh://build-box/project"]?.length, 1);

    const second = createDebugWorkbenchService({ dataRoot: () => data, ...TRUSTED });
    const localState = await second.getState({ workspace: local });
    assert.deepEqual(
      localState.breakpoints.map((entry) => [entry.line, entry.condition ?? null]),
      [
        [2, null],
        [5, "sum > 3"],
      ],
    );
    const otherState = await second.getState({ workspace: remoteLike });
    assert.deepEqual(otherState.breakpoints.map((entry) => entry.line), [9]);
    await second.clearBreakpoints({ workspace: local });
    assert.equal((await second.getState({ workspace: local })).breakpoints.length, 0);
    await second.disposeAllAndWait();
  } finally {
    await cleanup();
  }
});

test("invalid requests are refused before anything runs", async () => {
  const { root, data, cleanup } = await fixture();
  const service = createDebugWorkbenchService({ dataRoot: () => data, ...TRUSTED });
  try {
    await assert.rejects(service.launch({ workspace: { workspacePath: root }, program: "" } as never), /Invalid launch request/u);
    await assert.rejects(service.toggleBreakpoint({ workspace: { workspacePath: root }, path: "cart.js", line: 0 }), /Invalid breakpoint request/u);
    await assert.rejects(service.attach({ workspace: { workspacePath: root }, adapter: "node" } as never), /port or a process id/u);
  } finally {
    await service.disposeAllAndWait();
    await cleanup();
  }
});

test("debugpy (real adapter, when installed): breakpoint, locals, step and stop", { timeout: 90_000 }, async (t) => {
  const detected = await detectDebugAdapters({ env: process.env, searchDirectories: ["/opt/homebrew/bin", "/usr/local/bin"] });
  if (!detected.some((adapter) => adapter.info.name === "debugpy")) {
    t.skip("debugpy is not importable on this machine");
    return;
  }
  const { root, data, cleanup } = await fixture();
  const service = createDebugWorkbenchService({ dataRoot: () => data, ...TRUSTED });
  const workspace: DebugWorkspace = { workspacePath: root };
  const events = watch(service, root);
  try {
    await service.toggleBreakpoint({ workspace, path: join(root, "cart.py"), line: 4 });
    const { sessionId } = await service.launch({ workspace, program: "cart.py" });
    const snapshot = await events.until((value) => value.session?.state === "stopped" && value.session.frames.length > 0, "the debugpy stop", 60_000);
    assert.equal(snapshot.session?.adapter, "debugpy");
    assert.equal(snapshot.session?.frames[0]?.name, "total");
    assert.equal(snapshot.session?.frames[0]?.line, 4);
    const scopes = await service.scopes({ workspace, sessionId, frameId: snapshot.session!.frames[0]!.id });
    const locals = await service.variables({ workspace, sessionId, variablesReference: scopes[0]!.variablesReference });
    assert.equal(locals.find((variable) => variable.name === "i")?.value, "3");
    await service.control({ workspace, sessionId, action: "stepOver" });
    await events.until((value) => value.session?.stop?.reason === "step" && value.session.frames.length > 0, "the debugpy step", 30_000);
    await service.stop({ workspace, sessionId });
    await events.until((value) => value.session?.state === "ended", "the debugpy end", 30_000);
  } finally {
    events.dispose();
    await service.disposeAllAndWait();
    await cleanup();
  }
});
