import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, realpath, readFile, writeFile, rm, lstat, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createGitWorktreeService } from "../src/git/worktreeService.js";
import { createWorktreeParkingAdmission } from "../src/git/worktreeParkingAdmission.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import { reclaimParkingCheckout } from "../src/git/worktreeParkingReclaim.js";
import { createCodeMapService } from "../src/code-map/codeMapService.js";
import { createCodeMapStore } from "../src/code-map/codeMapStore.js";
import { createWorkspaceTaskService } from "../src/debug-workbench/tasks/workspaceTaskService.js";
const exec = promisify(execFile);
async function git(cwd: string, ...args: string[]) { return (await exec("git", args, { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } })).stdout.trim(); }
async function fixture(run: (input: { root: string; repo: string; path: string; branch: string; service: ReturnType<typeof createGitWorktreeService>; admission: ReturnType<typeof createWorktreeParkingAdmission> }) => Promise<void>, externalUse: (path: string) => Promise<void> = async () => {}) {
 const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-park-reclaim-"))); const repo = join(root, "repo");
 try { await mkdir(repo); await git(repo, "init", "-q", "-b", "main"); await git(repo, "config", "user.name", "Fixture"); await git(repo, "config", "user.email", "fixture@example.invalid"); await git(repo, "config", "commit.gpgsign", "false");
 await writeFile(join(repo, "tracked"), "base\n"); await git(repo, "add", "tracked"); await git(repo, "commit", "-qm", "base");
 const admission = createWorktreeParkingAdmission(); const service = createGitWorktreeService({ parkingActivity: async () => ({ busy: false }), parkingAdmission: admission, externalParkingUse: externalUse, managedRoot: () => join(root, "managed") });
 const created = await service.create({ workspacePath: repo, title: "Unfinished", taskId: "original-task" });
 await run({ root, repo, path: created.worktreePath, branch: created.branch, service, admission });
 } finally { await rm(root, { recursive: true, force: true }); }
}
test("explicit reclaim and restore preserve original task/path/branch, separate index and worktree bytes plus untracked data", async () => fixture(async ({ repo, path, branch, service, admission }) => {
 await writeFile(join(path, "tracked"), "index\n"); await git(path, "add", "tracked"); await writeFile(join(path, "tracked"), "worktree\n"); await writeFile(join(path, "untracked"), "retained\n");
 const parked = await service.parkCheckout({ workspacePath: repo, worktreePath: path, confirm: true });
 assert.equal(parked.state, "parked"); await assert.rejects(admission.acquireUse({ workspacePath: path }), /parked/); await assert.rejects(lstat(path), { code: "ENOENT" }); assert.equal(await git(repo, "branch", "--list", branch), branch);
 const restored = await service.restoreParked({ workspacePath: repo, recoveryId: parked.recoveryId, confirm: true });
 assert.equal(restored.checkout.worktreePath, path); assert.equal(restored.checkout.metadata.taskId, "original-task"); assert.equal(restored.checkout.branch, branch);
 assert.equal(await readFile(join(path, "tracked"), "utf8"), "worktree\n"); assert.equal(await git(path, "show", ":tracked"), "index"); assert.equal(await readFile(join(path, "untracked"), "utf8"), "retained\n");
 const retry = await service.restoreParked({ workspacePath: repo, recoveryId: parked.recoveryId, confirm: true }); assert.equal(retry.alreadyRecovered, true);
 await writeFile(join(path, "tracked"), "later\n"); await assert.rejects(service.restoreParked({ workspacePath: repo, recoveryId: parked.recoveryId, confirm: true }), /changed|differ/); assert.equal(await readFile(join(path, "tracked"), "utf8"), "later\n");
}));
test("external-use refusal preserves source and releases app admission", async () => fixture(async ({ repo, path, service, admission }) => {
 await assert.rejects(service.parkCheckout({ workspacePath: repo, worktreePath: path, confirm: true }), /external busy/);
 assert.equal(await readFile(join(path, "tracked"), "utf8"), "base\n"); (await admission.acquireUse({ workspacePath: path })).release();
 assert.equal((await service.listParking({ workspacePath: repo })).captures.length, 1);
}, async () => { throw new Error("external busy"); }));
test("occupied original path and moved original branch refuse restoration and retain recovery", async () => fixture(async ({ repo, path, branch, service }) => {
 const parked = await service.parkCheckout({ workspacePath: repo, worktreePath: path, confirm: true }); await mkdir(path); await writeFile(join(path, "foreign"), "foreign");
 await assert.rejects(service.restoreParked({ workspacePath: repo, recoveryId: parked.recoveryId, confirm: true }), /occupied/); assert.equal(await readFile(join(path, "foreign"), "utf8"), "foreign");
 await rm(path, { recursive: true }); await writeFile(join(repo, "tracked"), "next\n"); await git(repo, "add", "tracked"); await git(repo, "commit", "-qm", "next"); await git(repo, "branch", "-f", branch, "HEAD");
 await assert.rejects(service.restoreParked({ workspacePath: repo, recoveryId: parked.recoveryId, confirm: true }), /branch moved/); assert.equal((await service.listParking({ workspacePath: repo })).captures.length, 1);
}));

test("state interference after journal publication refuses removal, retains actual source and naturally releases admission", async () => {
 let checks = 0;
 await fixture(async ({ repo, path, service, admission }) => {
   await assert.rejects(service.parkCheckout({ workspacePath: repo, worktreePath: path, confirm: true }), /differ|changed/);
   assert.equal(await readFile(join(path, "tracked"), "utf8"), "interference\n");
   (await admission.acquireUse({ workspacePath: path })).release();
   assert.equal((await service.listParking({ workspacePath: repo })).captures[0]?.state, "captured");
 }, async (path) => { if (++checks === 2) await writeFile(join(path, "tracked"), "interference\n"); });
});

test("retained-state publication failure preserves both primary refusal and cleanup error without removing source", async () => fixture(async ({ repo, path, service }) => {
 const capture = await service.prepareParking({ workspacePath: repo, worktreePath: path, confirm: true }); const directory = dirname(capture.manifestPath); let checks = 0;
 const provider = createGitCommandProvider();
 try {
  await assert.rejects(reclaimParkingCheckout({ run: (cwd, args) => provider.run({ cwd, args, trust: "user-action" }), directory, repoRoot: repo, assertIdle: async () => {}, externalUse: async () => {
   if (++checks === 2) { await chmod(directory, 0o500); throw new Error("primary external refusal"); }
  } }), (error: unknown) => error instanceof AggregateError && error.errors.length === 2 && error.errors[0] instanceof Error && error.errors[0].message === "primary external refusal" && (error.errors[1] as NodeJS.ErrnoException).code === "EACCES");
  assert.equal(await readFile(join(path, "tracked"), "utf8"), "base\n");
 } finally { await chmod(directory, 0o700); }
}));

test("actual code-map owner retains permit after build returns and cancellation until its suspended parser settles", async () => fixture(async ({ root, path, admission }) => {
 await writeFile(join(path, "source.ts"), "export const fixture = 1;\n");
 let release!: () => void; let entered!: () => void; const started = new Promise<void>((resolve) => { entered = resolve; });
 const code = createCodeMapService({ parkingAdmission: admission, store: createCodeMapStore(join(root, "code-map")), createParser: async () => {
  entered(); await new Promise<void>((resolve) => { release = resolve; }); return { async parse() { return { definitions: [], references: {}, calls: [], imports: [] }; }, dispose() {} };
 } });
 try {
  await code.build({ workspace: { workspacePath: path } }); await started;
  assert.throws(() => admission.acquireExclusive({ workspacePath: path }), /in use/);
  code.disposeAll(); assert.throws(() => admission.acquireExclusive({ workspacePath: path }), /in use/);
  release(); await code.whenIdle(); admission.acquireExclusive({ workspacePath: path }).release();
 } finally { release?.(); code.disposeAll(); await code.whenIdle(); }
}));
test("actual pipeline owner retains permit after runId return until suspended preparation fails without spawning", async () => fixture(async ({ root, path, admission }) => {
 await writeFile(join(path, "package.json"), JSON.stringify({ scripts: { check: "node --version" } }));
 let rejectPreparation!: (error: Error) => void; let entered!: () => void; const started = new Promise<void>((resolve) => { entered = resolve; });
 const tasks = createWorkspaceTaskService({ parkingAdmission: admission, dataRoot: () => join(root, "task-data"), restoreWatchers: false, isFolderTrusted: async () => true,
  environment: async () => { entered(); return await new Promise<NodeJS.ProcessEnv>((_resolve, reject) => { rejectPreparation = reject; }); } });
 const workspace = { workspacePath: path };
 try {
  await tasks.discover({ workspace }); const snapshot = await tasks.getState({ workspace }); assert.equal(snapshot.tasks.length, 1);
  const pipeline = await tasks.savePipeline({ workspace, name: "Fixture", stages: [snapshot.tasks[0]!.id] });
  const run = await tasks.runPipeline({ workspace, id: pipeline.id }); assert.ok(run.runId); await started;
  assert.throws(() => admission.acquireExclusive({ workspacePath: path }), /in use/);
  rejectPreparation(new Error("injected preparation failure"));
  for (let i = 0; i < 100; i += 1) { if ((await tasks.getState({ workspace })).run?.state !== "running") break; await new Promise<void>((resolve) => setImmediate(resolve)); }
  assert.equal((await tasks.getState({ workspace })).run?.state, "failed"); admission.acquireExclusive({ workspacePath: path }).release();
 } finally { rejectPreparation?.(new Error("fixture cleanup")); await tasks.disposeAllAndWait(); }
}));
