// Workspace tasks and pipelines (specs/workspace-tasks.md) with real processes: discovery from
// package.json, a Makefile and Cargo.toml; pipelines of real `make` stages; terminal launches.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { workspaceTasksSnapshotSchema, type DebugWorkspace, type WorkspaceTasksSnapshot } from "../packages/shared/src/debug-workbench.js";
import { makeTargets } from "../packages/services/src/debug-workbench/tasks/taskDiscovery.js";
import { createWorkspaceTaskService } from "../packages/services/src/debug-workbench/tasks/workspaceTaskService.js";
import { workbenchEnvironment } from "../packages/services/src/debug-workbench/workbenchPolicy.js";

const TRUSTED = { isFolderTrusted: async () => true, environment: async () => workbenchEnvironment(process.env, undefined) };

const MAKEFILE = [
  "VERSION := 1",
  ".PHONY: build test fail slow",
  "build:",
  "\t@echo building > build.out",
  "\t@echo built",
  "test: build",
  "\t@echo testing",
  "fail:",
  "\t@echo about to fail",
  "\t@exit 3",
  "slow:",
  "\t@echo $$$$ > slow.pid",
  "\t@sleep 30",
  "%.o: %.c",
  "\tcc -c $<",
  "",
].join("\n");

async function workspace(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-tasks-ws-"));
  const data = await mkdtemp(join(tmpdir(), "orvlet-tasks-data-"));
  for (const [name, text] of Object.entries(files)) await writeFile(join(root, name), text);
  return {
    root,
    data,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
      await rm(data, { recursive: true, force: true });
    },
  };
}

async function until(read: () => Promise<WorkspaceTasksSnapshot>, check: (value: WorkspaceTasksSnapshot) => boolean, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = workspaceTasksSnapshotSchema.parse(await read());
    if (check(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out: ${JSON.stringify(value).slice(0, 1500)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test("Makefile targets: explicit targets only", () => {
  assert.deepEqual(makeTargets(MAKEFILE), ["build", "test", "fail", "slow"]);
  assert.deepEqual(makeTargets("all clean: deps\nx = y\n\tnot: a target\n"), ["all", "clean"]);
});

test("discovery reads package.json scripts with the project's package manager, Makefile targets and Cargo commands", async () => {
  const { root, data, cleanup } = await workspace({
    "package.json": JSON.stringify({ scripts: { build: "tsc -b", "lint:fix": "oxlint --fix", "--version": "x" } }),
    "pnpm-lock.yaml": "lockfileVersion: 9\n",
    Makefile: MAKEFILE,
    "Cargo.toml": "[package]\nname = \"x\"\n",
  });
  const service = createWorkspaceTaskService({ dataRoot: () => data, ...TRUSTED });
  try {
    const ws: DebugWorkspace = { workspacePath: root };
    await service.discover({ workspace: ws });
    const snapshot = workspaceTasksSnapshotSchema.parse(await service.getState({ workspace: ws }));
    assert.deepEqual(
      snapshot.tasks.map((task) => task.command),
      ["pnpm run build", "pnpm run lint:fix", "make build", "make test", "make fail", "make slow", "cargo build", "cargo check", "cargo test", "cargo run", "cargo clippy"],
    );
    assert.equal(snapshot.tasks[0]?.detail, "tsc -b");
  } finally {
    await service.disposeAllAndWait();
    await cleanup();
  }
});

test("a pipeline runs real stages in order, stops at a failing stage and skips the rest; pipelines persist", { timeout: 60_000 }, async () => {
  const { root, data, cleanup } = await workspace({ Makefile: MAKEFILE });
  const service = createWorkspaceTaskService({ dataRoot: () => data, ...TRUSTED });
  const ws: DebugWorkspace = { workspacePath: root };
  try {
    await service.discover({ workspace: ws });
    const good = await service.savePipeline({ workspace: ws, name: "Build and test", stages: ["make:build", "make:test"] });
    const bad = await service.savePipeline({ workspace: ws, name: "Fails", stages: ["make:build", "make:fail", "make:test"] });
    const first = await service.runPipeline({ workspace: ws, id: good.id });
    let snapshot = await until(() => service.getState({ workspace: ws }), (value) => value.run?.id === first.runId && value.run.state !== "running");
    assert.equal(snapshot.run?.state, "passed");
    assert.deepEqual(snapshot.run?.stages.map((stage) => [stage.label, stage.state, stage.exitCode]), [
      ["make build", "passed", 0],
      ["make test", "passed", 0],
    ]);
    assert.match(snapshot.run!.stages[0]!.output, /built/u);
    assert.equal((await readFile(join(root, "build.out"), "utf8")).trim(), "building");

    const second = await service.runPipeline({ workspace: ws, id: bad.id });
    snapshot = await until(() => service.getState({ workspace: ws }), (value) => value.run?.id === second.runId && value.run.state !== "running");
    assert.equal(snapshot.run?.state, "failed");
    assert.deepEqual(snapshot.run?.stages.map((stage) => stage.state), ["passed", "failed", "skipped"]);
    assert.match(snapshot.run!.stages[1]!.output, /about to fail/u);
    assert.match(snapshot.run!.message ?? "", /make fail failed/u);

    await service.disposeAllAndWait();
    const again = createWorkspaceTaskService({ dataRoot: () => data, ...TRUSTED });
    const reloaded = workspaceTasksSnapshotSchema.parse(await again.getState({ workspace: ws }));
    assert.deepEqual(reloaded.pipelines.map((pipeline) => pipeline.name), ["Build and test", "Fails"]);
    await again.deletePipeline({ workspace: ws, id: bad.id });
    assert.deepEqual((await again.getState({ workspace: ws })).pipelines.map((pipeline) => pipeline.name), ["Build and test"]);
    await again.disposeAllAndWait();
  } finally {
    await service.disposeAllAndWait();
    await cleanup();
  }
});

test("cancel ends the running stage's process group; the rest are cancelled", { timeout: 60_000 }, async () => {
  const { root, data, cleanup } = await workspace({ Makefile: MAKEFILE });
  const service = createWorkspaceTaskService({ dataRoot: () => data, ...TRUSTED });
  const ws: DebugWorkspace = { workspacePath: root };
  try {
    await service.discover({ workspace: ws });
    const pipeline = await service.savePipeline({ workspace: ws, name: "Slow", stages: ["make:slow", "make:build"] });
    const { runId } = await service.runPipeline({ workspace: ws, id: pipeline.id });
    await assert.rejects(service.runPipeline({ workspace: ws, id: pipeline.id }), /already running/u);
    await until(() => service.getState({ workspace: ws }), () => existsSync(join(root, "slow.pid")));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const shellPid = Number((await readFile(join(root, "slow.pid"), "utf8")).trim());
    await service.cancelPipeline({ workspace: ws, runId: "stale" });
    await service.cancelPipeline({ workspace: ws, runId });
    const snapshot = await until(() => service.getState({ workspace: ws }), (value) => value.run?.state !== "running");
    assert.equal(snapshot.run?.state, "cancelled");
    assert.deepEqual(snapshot.run?.stages.map((stage) => stage.state), ["cancelled", "cancelled"]);
    let alive = true;
    try {
      process.kill(shellPid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, "the stage's shell is gone");
    assert.equal(existsSync(join(root, "build.out")), false, "the next stage never ran");
  } finally {
    await service.disposeAllAndWait();
    await cleanup();
  }
});

test("terminal launches: trusted local folders only, taken once, expire", async () => {
  const { root, data, cleanup } = await workspace({ Makefile: MAKEFILE });
  let clock = 1_000;
  const service = createWorkspaceTaskService({ dataRoot: () => data, ...TRUSTED, now: () => clock });
  const untrusted = createWorkspaceTaskService({ dataRoot: () => data, environment: TRUSTED.environment, isFolderTrusted: async () => false });
  const ws: DebugWorkspace = { workspacePath: root };
  try {
    await assert.rejects(untrusted.prepareTerminal({ workspace: ws, taskId: "make:build" }), /Trust this folder/u);
    await assert.rejects(
      service.prepareTerminal({ workspace: { workspacePath: root, workspaceIdentity: "remote:ssh:h:22:u:/x" }, taskId: "make:build" }),
      /local workspaces/u,
    );
    const { launchId, title } = await service.prepareTerminal({ workspace: ws, taskId: "make:build" });
    assert.equal(title, "make build");
    const launch = service.takeTerminalLaunch(launchId);
    assert.ok(launch);
    assert.match(launch!.file, /\/make$/u);
    assert.deepEqual(launch!.args, ["build"]);
    assert.equal(launch!.cwd, root);
    assert.equal(service.takeTerminalLaunch(launchId), null, "taken once");
    const late = await service.prepareTerminal({ workspace: ws, taskId: "make:test" });
    clock += 61_000;
    assert.equal(service.takeTerminalLaunch(late.launchId), null, "expired");
    await assert.rejects(service.prepareTerminal({ workspace: ws, taskId: "make:missing" }), /no longer in the list/u);
  } finally {
    await service.disposeAllAndWait();
    await untrusted.disposeAllAndWait();
    await cleanup();
  }
});
