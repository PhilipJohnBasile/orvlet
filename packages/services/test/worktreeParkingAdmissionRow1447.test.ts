import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProxyChannel } from "@orvlet/rpc";
import { workspaceTasksSnapshotSchema, type WorkspaceTasksSnapshot } from "@orvlet/shared/debug-workbench";
import { createWorkspaceTaskService } from "../src/debug-workbench/tasks/workspaceTaskService.js";
import { createWorktreeParkingAdmission, withWorktreeOperationAdmission, worktreeOperationTarget, withWorktreeWatcherAdmission, createWorktreeProcessPermit, requireWorktreeProcessGroupClosed } from "../src/git/worktreeParkingAdmission.js";

test("Run task snapshots retain synchronous RPC subscriptions and command admission", { timeout: 5_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-run-subscription-"));
  const admission = createWorktreeParkingAdmission();
  const owner = createWorkspaceTaskService({ dataRoot: () => join(root, "data"), restoreWatchers: false });
  const service = withWorktreeOperationAdmission(owner, admission, (_name, args) => worktreeOperationTarget(args));
  const channel = ProxyChannel.fromService<undefined>(service);
  const workspace = { workspacePath: root };
  let subscription: { dispose(): void } | undefined;
  let exclusive: { release(): void } | undefined;
  const seen: WorkspaceTasksSnapshot[] = [];
  try {
    await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { build: "never executed" } }));
    exclusive = admission.acquireExclusive(workspace);
    const event = channel.listen<WorkspaceTasksSnapshot>(undefined, "onDynamicState", root);
    // Retain the shape failure without allowing a broken Promise<Event> rejection to escape.
    if (typeof event !== "function") await Promise.resolve(event).catch(() => undefined);
    assert.equal(typeof event, "function", "Host RPC needs an Event now, not a Promise<Event>");
    const first = new Promise<WorkspaceTasksSnapshot>((resolve) => {
      subscription = event((value) => { seen.push(workspaceTasksSnapshotSchema.parse(value)); resolve(value); });
    });
    assert.equal((await first).workspaceKey, root);
    await assert.rejects(channel.call(undefined, "discover", [{ workspace }]), /reserved/);
    exclusive.release(); exclusive = undefined;
    await channel.call(undefined, "discover", [{ workspace }]);
    assert.equal(seen.at(-1)?.tasks[0]?.id, "npm:build", "subsequent snapshots still cross RPC");
    const count = seen.length;
    subscription!.dispose(); subscription = undefined;
    await channel.call(undefined, "discover", [{ workspace }]);
    assert.equal(seen.length, count, "disposed subscriptions receive no subsequent snapshots");
    assert.equal((await channel.call<WorkspaceTasksSnapshot>(undefined, "getState", [{ workspace }])).discovery, "done");
    admission.acquireExclusive(workspace).release();
  } finally {
    subscription?.dispose(); exclusive?.release();
    await owner.disposeAllAndWait();
    await rm(root, { recursive: true, force: true });
  }
});

test("reservation excludes a suspended ordinary write, then excludes runtime and nested file starts until release", async () => {
  const admission = createWorktreeParkingAdmission();
  let finish!: () => void;
  const service = withWorktreeOperationAdmission({ async write(params: { path: string }) { await new Promise<void>((resolve) => { finish = resolve; }); return params.path; } }, admission, (_name, args) => worktreeOperationTarget(args));
  const pending = service.write({ path: "/owned/checkout/file" });
  assert.throws(() => admission.acquireExclusive({ workspacePath: "/owned/checkout" }), /in use/);
  while (!finish) await new Promise<void>((resolve) => setImmediate(resolve));
  finish(); assert.equal(await pending, "/owned/checkout/file");
  const lease = admission.acquireExclusive({ workspacePath: "/owned/checkout" }, "/owned/repo");
  await assert.rejects(admission.acquireUse({ workspacePath: "/owned/checkout", workspaceIdentity: "another-identity" }), /reserved/);
  await assert.rejects(admission.acquireUse({ workspacePath: "/owned/checkout/child" }), /reserved/);
  await assert.rejects(admission.acquireUse({ workspacePath: "/owned/repo", resource: "git" }), /reserved/);
  (await admission.acquireUse({ workspacePath: "/owned/repo" })).release();
  const other = await admission.acquireUse({ workspacePath: "/separate/repo" }); other.release();
  lease.release(); lease.release(); (await admission.acquireUse({ workspacePath: "/owned/checkout" })).release();
});
test("failed ordinary operation releases naturally and callback-target worktree wins over parent project", async () => {
  const admission = createWorktreeParkingAdmission();
  const service = withWorktreeOperationAdmission({ async fail(_params: { rootPath: string }) { throw new Error("injected"); } }, admission, (_name, args) => worktreeOperationTarget(args));
  await assert.rejects(service.fail({ rootPath: "/owned/check" }), /injected/);
  const lease = admission.acquireExclusive({ workspacePath: "/owned/check" }); lease.release();
  assert.deepEqual(worktreeOperationTarget([{ worktreePath: "/owned/work", project: { workspacePath: "/owned/main" } }]), { workspacePath: "/owned/work" });
  assert.deepEqual(worktreeOperationTarget([{ project: { workspacePath: "/owned/main", workspaceIdentity: " remote " } }]), { workspacePath: "/owned/main", workspaceIdentity: " remote " });
});

test("internal owner setup may enter only its held reservation; detached old context cannot bypass a later reservation", async () => {
  const admission = createWorktreeParkingAdmission();
  const owner = admission.acquireExclusive({ workspacePath: "/owned/setup" });
  let delayed!: () => Promise<void>;
  await owner.run(async () => {
    (await admission.acquireUse({ workspacePath: "/owned/setup" })).release();
    delayed = async () => { await admission.acquireUse({ workspacePath: "/owned/setup" }); };
  });
  await assert.rejects(admission.acquireUse({ workspacePath: "/owned/setup" }), /reserved/);
  owner.release(); const next = admission.acquireExclusive({ workspacePath: "/owned/setup" });
  await assert.rejects(delayed(), /reserved/); next.release();
});
test("public watcher permit remains through failure and releases only after successful close", async () => {
  const admission = createWorktreeParkingAdmission(); let fail = true;
  const service = withWorktreeWatcherAdmission({ async watch() { return { id: "watch" }; }, async unwatch() { if (fail) throw new Error("close failed"); }, disposeAll() {} }, admission);
  await service.watch({ path: "/owned/watch" });
  assert.throws(() => admission.acquireExclusive({ workspacePath: "/owned/watch" }), /in use/);
  await assert.rejects(service.unwatch({ id: "watch" }), /close failed/);
  assert.throws(() => admission.acquireExclusive({ workspacePath: "/owned/watch" }), /in use/);
  fail = false; await service.unwatch({ id: "watch" }); admission.acquireExclusive({ workspacePath: "/owned/watch" }).release();
});

test("terminal stop/forgotten UI does not admit parking before the actual backend exit event", async () => {
 const admission = createWorktreeParkingAdmission();
 const permit = await admission.acquireUse({ workspacePath: "/owned/terminal" });
 const lifetime = createWorktreeProcessPermit(permit);
 lifetime.requestStop();
 assert.throws(() => admission.acquireExclusive({ workspacePath: "/owned/terminal" }), /in use/);
 lifetime.observeExit(); lifetime.observeExit();
 admission.acquireExclusive({ workspacePath: "/owned/terminal" }).release();
});

// Spec: specs/worktrees.md, app-owned closure must be positive before explicit reclaim.
test("EPERM requires fresh census absence and refuses an actually live owned group", { concurrency: false, skip: process.platform !== "darwin" }, async () => {
  const { stdout } = await promisify(execFile)("/bin/ps", ["-axo", "pid=,pgid="], { timeout: 5000, maxBuffer: 1024 * 1024 });
  const rows = stdout.trim().split("\n").map((line) => line.trim().split(/\s+/).map(Number));
  const group = rows.find((row) => row[0] === process.pid)?.[1]; assert.ok(group && group > 0);
  const absent = Math.max(...rows.flat()) + 10000;
  const original = process.kill;
  process.kill = ((pid: number, signal?: number | NodeJS.Signals) => {
    assert.equal(signal, 0); assert.ok(pid < 0);
    throw Object.assign(new Error("Owned injected EPERM"), { code: "EPERM" });
  }) as typeof process.kill;
  try { await requireWorktreeProcessGroupClosed(absent); await assert.rejects(requireWorktreeProcessGroupClosed(group), /group remains/); }
  finally { process.kill = original; }
});
