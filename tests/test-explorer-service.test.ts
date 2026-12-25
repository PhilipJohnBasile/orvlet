// Test Explorer (specs/test-explorer.md): discovery and runs against real fixture workspaces with the
// real `node --test` runner — nothing is simulated.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { testExplorerSnapshotSchema, type DebugWorkspace, type TestExplorerSnapshot } from "../packages/shared/src/debug-workbench.js";
import { testItemId } from "../packages/shared/src/testExplorer.js";
import { createTestExplorerService, type TestExplorerServiceImpl } from "../packages/services/src/debug-workbench/testing/testExplorerService.js";
import { createDebugWorkbenchService } from "../packages/services/src/debug-workbench/debugWorkbenchService.js";
import { workbenchEnvironment } from "../packages/services/src/debug-workbench/workbenchPolicy.js";

/** A trusted folder, and the default environment policy without reading any user settings. */
const TRUSTED = { isFolderTrusted: async () => true, environment: async () => workbenchEnvironment(process.env, undefined) };

const MATH_TEST = `import { describe, it, test } from "node:test";
import assert from "node:assert/strict";
import { add } from "./math.js";

describe("math", () => {
  it("adds", () => {
    assert.equal(add(1, 2), 3);
  });
  it("fails", () => {
    assert.deepEqual({ total: add(1, 2) }, { total: 4 });
  });
  it.skip("skipped", () => {});
});

test("prints", () => {
  console.log("hello from the test");
});
`;

const MATH_SOURCE = `export function add(a, b) {
  if (a < 0) {
    return -1;
  }
  return a + b;
}
`;

const HANG_TEST = `import { test } from "node:test";
test("hangs", async () => {
  await new Promise(() => setInterval(() => {}, 1000));
});
`;

const TS_TEST = `import { test } from "node:test";
import assert from "node:assert/strict";
interface Box { value: number }
test("typed", () => {
  const box: Box = { value: 2 };
  assert.equal(box.value * 2, 4);
});
`;

async function workspaceWith(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-tests-ws-"));
  const data = await mkdtemp(join(tmpdir(), "orvlet-tests-data-"));
  await writeFile(join(root, "package.json"), JSON.stringify({ type: "module" }));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return {
    root,
    data,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
      await rm(data, { recursive: true, force: true });
    },
  };
}

function watch(service: TestExplorerServiceImpl, key: string) {
  const snapshots: TestExplorerSnapshot[] = [];
  const waiters = new Set<() => void>();
  const subscription = service.onDynamicState(key)((snapshot) => {
    snapshots.push(testExplorerSnapshotSchema.parse(snapshot));
    for (const waiter of waiters) waiter();
  });
  return {
    until(predicate: (snapshot: TestExplorerSnapshot) => boolean, what: string, timeoutMs = 30_000): Promise<TestExplorerSnapshot> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`Timed out waiting for ${what}; last: ${JSON.stringify(snapshots[snapshots.length - 1]).slice(0, 2000)}`));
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

function item(snapshot: TestExplorerSnapshot, path: string, namePath: string[]) {
  return snapshot.files.find((file) => file.path === path)?.items.find((entry) => entry.id === testItemId(path, namePath));
}

test("discovers node:test files and items, ignoring other runners' files, node_modules and non-test files", { timeout: 30_000 }, async () => {
  const { root, data, cleanup } = await workspaceWith({
    "src/math.js": MATH_SOURCE,
    "src/math.test.js": MATH_TEST,
    "test/helpers.js": `import { test } from "node:test";\ntest("helper check", () => {});\n`,
    "src/vitest.test.ts": `import { test } from "vitest";\ntest("not ours", () => {});\n`,
    "node_modules/pkg/a.test.js": `import { test } from "node:test";\ntest("dependency", () => {});\n`,
    "src/notes.js": `import { test } from "node:test";\n`,
  });
  const service = createTestExplorerService({ dataRoot: () => data, ...TRUSTED });
  try {
    const workspace: DebugWorkspace = { workspacePath: root };
    await service.discover({ workspace });
    const snapshot = testExplorerSnapshotSchema.parse(await service.getState({ workspace }));
    assert.equal(snapshot.discovery, "done");
    assert.equal(snapshot.runner.available, true);
    assert.deepEqual(
      snapshot.files.map((file) => file.path),
      [join(root, "src/math.test.js"), join(root, "test/helpers.js")],
    );
    const labels = snapshot.files[0]!.items.map((entry) => entry.namePath.join(" › "));
    assert.deepEqual(labels, ["math", "math › adds", "math › fails", "math › skipped", "prints"]);
    assert.ok(snapshot.files[0]!.items.every((entry) => entry.status === "idle"));
  } finally {
    await service.disposeAllAndWait();
    await cleanup();
  }
});

test("run all: real pass/fail/skip results with durations, expected/actual, failure location, output and coverage", { timeout: 60_000 }, async () => {
  const { root, data, cleanup } = await workspaceWith({ "src/math.js": MATH_SOURCE, "src/math.test.js": MATH_TEST });
  const service = createTestExplorerService({ dataRoot: () => data, ...TRUSTED });
  const workspace: DebugWorkspace = { workspacePath: root };
  const events = watch(service, root);
  const file = join(root, "src/math.test.js");
  try {
    await service.discover({ workspace });
    const { runId } = await service.run({ workspace, coverage: true });
    const done = await events.until((value) => value.run?.id === runId && value.run.state !== "running", "the run to finish");
    assert.equal(done.run?.state, "failed");
    assert.equal(done.run?.passed, 2);
    assert.equal(done.run?.failed, 1);
    assert.equal(done.run?.skipped, 1);
    assert.match(done.run?.command ?? "", /^node --test --experimental-test-coverage src\/math\.test\.js$/u);
    assert.equal(item(done, file, ["math", "adds"])?.status, "passed");
    assert.ok((item(done, file, ["math", "adds"])?.durationMs ?? -1) >= 0);
    assert.equal(item(done, file, ["math", "skipped"])?.status, "skipped");
    assert.equal(item(done, file, ["math"])?.status, "failed", "a suite with a failing test fails");
    const failed = item(done, file, ["math", "fails"]);
    assert.equal(failed?.status, "failed");
    assert.match(failed?.failure?.message ?? "", /deep-equal|deepStrictEqual|Expected values/u);
    assert.match(failed?.failure?.expected ?? "", /total: 4/u);
    assert.match(failed?.failure?.actual ?? "", /total: 3/u);
    assert.deepEqual(failed?.failure?.location, { path: file, line: 10 });
    assert.equal(done.files[0]?.status, "failed");
    assert.match(done.run?.output ?? "", /hello from the test/u);
    const coverage = done.run?.coverage;
    assert.ok(coverage, "coverage is reported");
    assert.ok(coverage!.totalLines > 0);
    assert.ok(coverage!.linesPct > 0 && coverage!.linesPct < 100, `line coverage ${coverage!.linesPct}`);
    assert.ok(coverage!.branchesPct < 100, "the a < 0 branch is not covered");
  } finally {
    events.dispose();
    await service.disposeAllAndWait();
    await cleanup();
  }
});

test("run one test or one suite through the name pattern; other tests stay untouched", { timeout: 60_000 }, async () => {
  const { root, data, cleanup } = await workspaceWith({ "src/math.js": MATH_SOURCE, "src/math.test.js": MATH_TEST });
  const service = createTestExplorerService({ dataRoot: () => data, ...TRUSTED });
  const workspace: DebugWorkspace = { workspacePath: root };
  const events = watch(service, root);
  const file = join(root, "src/math.test.js");
  try {
    await service.discover({ workspace });
    const first = await service.run({ workspace, itemIds: [testItemId(file, ["math", "adds"])] });
    let done = await events.until((value) => value.run?.id === first.runId && value.run.state !== "running", "the single run");
    assert.equal(done.run?.state, "passed");
    assert.equal(done.run?.passed, 1);
    assert.equal(item(done, file, ["math", "adds"])?.status, "passed");
    assert.equal(item(done, file, ["prints"])?.status, "idle", "not selected, not run");
    await assert.rejects(service.run({ workspace, itemIds: ["missing::x"] }), /no longer in the list/u);

    const second = await service.run({ workspace, itemIds: [testItemId(file, ["math"])] });
    done = await events.until((value) => value.run?.id === second.runId && value.run.state !== "running", "the suite run");
    assert.equal(done.run?.state, "failed");
    assert.equal(item(done, file, ["math", "fails"])?.status, "failed");
    assert.equal(item(done, file, ["math", "adds"])?.status, "passed");
  } finally {
    events.dispose();
    await service.disposeAllAndWait();
    await cleanup();
  }
});

test("cancel ends a hanging run and its process group", { timeout: 60_000 }, async () => {
  const { root, data, cleanup } = await workspaceWith({ "hang.test.js": HANG_TEST });
  const service = createTestExplorerService({ dataRoot: () => data, ...TRUSTED });
  const workspace: DebugWorkspace = { workspacePath: root };
  const events = watch(service, root);
  const file = join(root, "hang.test.js");
  try {
    await service.discover({ workspace });
    const { runId } = await service.run({ workspace });
    await events.until((value) => item(value, file, ["hangs"])?.status === "running", "the test to start");
    await assert.rejects(service.run({ workspace }), /already in progress/u);
    const before = execFileSync("pgrep", ["-f", file], { encoding: "utf8" }).trim();
    assert.ok(before.length > 0, "the runner is running");
    await service.cancel({ workspace, runId: "stale" });
    await service.cancel({ workspace, runId });
    const done = await events.until((value) => value.run?.state === "cancelled", "the cancelled run");
    assert.equal(item(done, file, ["hangs"])?.status, "idle");
    await new Promise((resolve) => setTimeout(resolve, 300));
    let left = "";
    try {
      left = execFileSync("pgrep", ["-f", file], { encoding: "utf8" }).trim();
    } catch {
      left = "";
    }
    assert.equal(left, "", "no runner process is left");
  } finally {
    events.dispose();
    await service.disposeAllAndWait();
    await cleanup();
  }
});

test("TypeScript tests use the workspace's tsx when present; a symlinked workspace keeps its spelling", { timeout: 60_000 }, async () => {
  const { root, data, cleanup } = await workspaceWith({ "typed.test.ts": TS_TEST });
  const repoTsx = join(process.cwd(), "node_modules", "tsx");
  await mkdir(join(root, "node_modules"), { recursive: true });
  await symlink(repoTsx, join(root, "node_modules", "tsx"));
  const service = createTestExplorerService({ dataRoot: () => data, ...TRUSTED });
  const workspace: DebugWorkspace = { workspacePath: root };
  const events = watch(service, root);
  try {
    await service.discover({ workspace });
    const { runId } = await service.run({ workspace });
    const done = await events.until((value) => value.run?.id === runId && value.run.state !== "running", "the tsx run");
    assert.equal(done.run?.state, "passed", done.run?.output);
    assert.match(done.run?.command ?? "", /--import tsx/u);
    assert.match(done.runner.description, /with tsx/u);
    assert.equal(item(done, join(root, "typed.test.ts"), ["typed"])?.status, "passed");
  } finally {
    events.dispose();
    await service.disposeAllAndWait();
    await cleanup();
  }
});

test("debug test: starts the selected test under the Run and Debug session with its breakpoint", { timeout: 60_000 }, async () => {
  const { root, data, cleanup } = await workspaceWith({ "src/math.js": MATH_SOURCE, "src/math.test.js": MATH_TEST });
  const debug = createDebugWorkbenchService({ dataRoot: () => data, ...TRUSTED });
  const service = createTestExplorerService({ dataRoot: () => data, ...TRUSTED, debugWorkbench: debug });
  const workspace: DebugWorkspace = { workspacePath: root };
  const file = join(root, "src/math.test.js");
  const snapshots: Array<import("../packages/shared/src/debug-workbench.js").DebugWorkbenchSnapshot> = [];
  const subscription = debug.onDynamicState(root)((value) => snapshots.push(value));
  try {
    await service.discover({ workspace });
    await debug.toggleBreakpoint({ workspace, path: join(root, "src/math.js"), line: 5 });
    const { sessionId } = await service.debug({ workspace, itemId: testItemId(file, ["math", "adds"]) });
    const deadline = Date.now() + 20_000;
    let stopped: (typeof snapshots)[number] | undefined;
    while (Date.now() < deadline) {
      stopped = snapshots.findLast((value) => value.session?.state === "stopped" && value.session.frames.length > 0);
      if (stopped) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(stopped, `the test stopped in the code under test: ${JSON.stringify(snapshots.at(-1))}`);
    assert.equal(stopped!.session?.label, "Test: math › adds");
    assert.equal(stopped!.session?.frames[0]?.name, "add");
    assert.equal(stopped!.session?.frames[0]?.path, join(root, "src/math.js"));
    assert.equal(stopped!.session?.frames[0]?.line, 5);
    await debug.stop({ workspace, sessionId });
  } finally {
    subscription.dispose();
    await service.disposeAllAndWait();
    await debug.disposeAllAndWait();
    await cleanup();
  }
});
