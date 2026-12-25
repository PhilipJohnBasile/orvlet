import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import type { GitBatchAction, GitBatchPlan } from "@orvlet/shared";
import { createGitBatchService } from "../src/git/gitBatchService.js";
import { createGitService } from "../src/git/gitService.js";
import { createGitCliRepo } from "../src/git/repo/gitCliRepo.js";
import { createGitCommandProvider, type GitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
const exec = promisify(execFile);
async function git(cwd: string, ...args: string[]) { return (await exec("git", args, { cwd })).stdout.trim(); }
async function identity(cwd: string) {
  await git(cwd, "config", "user.name", "Batch Fixture"); await git(cwd, "config", "user.email", "fixture@example.invalid");
  await git(cwd, "config", "commit.gpgsign", "false");
}
async function fixture(run: (root: string, seed: string, first: string, second: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-git-batch-")));
  const seed = join(root, "seed"), first = join(root, "first"), second = join(root, "second");
  try {
    await git(root, "init", "-q", "--bare", "-b", "main", "remote.git");
    await git(root, "clone", "-q", join(root, "remote.git"), seed); await identity(seed);
    await writeFile(join(seed, "file"), "initial\n"); await git(seed, "add", "."); await git(seed, "commit", "-qm", "initial"); await git(seed, "push", "-qu", "origin", "main");
    await git(root, "clone", "-q", join(root, "remote.git"), first); await identity(first);
    await git(root, "clone", "-q", join(root, "remote.git"), second); await identity(second);
    await writeFile(join(seed, "file"), "upstream\n"); await git(seed, "commit", "-qam", "upstream"); await git(seed, "push", "-q");
    await run(root, seed, first, second);
  } finally { await rm(root, { recursive: true, force: true }); }
}
function make(provider = createGitCommandProvider()) { return createGitBatchService({ repo: createGitCliRepo({ commandProvider: provider }), commandProvider: provider }); }
function request(plan: GitBatchPlan, action: GitBatchAction) { return { ...plan.target, action, expectedRepositoryId: plan.repositoryId, expectedStateHash: plan.stateHash }; }
test("real local fetch updates remote refs only; pull fast-forwards and independently retains a second repository failure", async () => fixture(async (root, seed, first, second) => {
  const service = createGitService(), before = await git(first, "rev-parse", "HEAD"), upstream = await git(seed, "rev-parse", "HEAD");
  const fetch = await service.runBatchRepository(request(await service.inspectBatchRepository({ workspacePath: first }), "fetch"));
  assert.equal(fetch.status, "completed"); assert.equal(await git(first, "rev-parse", "HEAD"), before); assert.equal(await git(first, "rev-parse", "origin/main"), upstream);
  await git(second, "remote", "set-url", "origin", join(root, "missing-remote.git"));
  const receipts = [];
  for (const workspacePath of [second, first]) receipts.push(await service.runBatchRepository(request(await service.inspectBatchRepository({ workspacePath }), "pull")));
  assert.deepEqual(receipts.map((r) => r.status), ["failed", "completed"]);
  assert.equal(receipts[1]!.beforeHead, before); assert.equal(receipts[1]!.afterHead, upstream);
  assert.equal(await git(first, "rev-parse", "HEAD"), upstream); assert.equal(await git(second, "rev-parse", "HEAD"), before);
  assert.doesNotMatch(receipts[0]!.message, /missing-remote/);
}));
test("stale remote, HEAD and dirty state are refused before a mutation process; fresh dirty pull is refused", async () => fixture(async (root, _seed, first) => {
  let mutations = 0; const real = createGitCommandProvider();
  const provider: GitCommandProvider = { ...real, run: async (input) => { if (input.trust === "user-action") mutations++; return real.run(input); } };
  const service = make(provider), plan = await service.inspectBatchRepository({ workspacePath: first });
  await git(first, "remote", "set-url", "origin", join(root, "other.git"));
  assert.equal((await service.runBatchRepository(request(plan, "fetch"))).status, "refused");
  await git(first, "remote", "set-url", "origin", join(root, "remote.git"));
  await writeFile(join(first, "untracked"), "owned user data");
  assert.equal((await service.runBatchRepository(request(plan, "pull"))).status, "refused");
  const dirty = await service.inspectBatchRepository({ workspacePath: first });
  assert.match(dirty.pullBlocked!, /untracked/); assert.equal((await service.runBatchRepository(request(dirty, "pull"))).status, "refused");
  await git(first, "add", "."); await git(first, "commit", "-qm", "local");
  assert.equal((await service.runBatchRepository(request(plan, "fetch"))).status, "refused"); assert.equal(mutations, 0);
}));
test("diverged pull fails without rebase, reset, deletion or retry", async () => fixture(async (_root, _seed, first) => {
  await writeFile(join(first, "local"), "retain me"); await git(first, "add", "."); await git(first, "commit", "-qm", "local independent commit");
  const before = await git(first, "rev-parse", "HEAD"); let mutations = 0; const real = createGitCommandProvider();
  const service = make({ ...real, run: async (input) => { if (input.trust === "user-action") mutations++; return real.run(input); } });
  const result = await service.runBatchRepository(request(await service.inspectBatchRepository({ workspacePath: first }), "pull"));
  assert.equal(result.status, "failed"); assert.equal(mutations, 1); assert.equal(await git(first, "rev-parse", "HEAD"), before);
  assert.equal(await git(first, "status", "--porcelain"), "");
}));
test("repository trust rejection propagates before execution without a service retry and preserves workspace identity", async () => fixture(async (_root, _seed, first) => {
  const real = createGitCommandProvider(); let rejected = 0;
  const denial = Object.assign(new Error("Explicit repository trust is required"), { code: "GIT_REPOSITORY_TRUST_REQUIRED" });
  const service = make({ ...real, run: async (input) => { if (input.trust === "user-action") { rejected++; assert.equal(input.workspace?.workspaceIdentity, "host-a/repo"); throw denial; } return real.run(input); } });
  const plan = await service.inspectBatchRepository({ workspacePath: first, workspaceIdentity: "host-a/repo", remoteSessionId: "session-a" });
  await assert.rejects(service.runBatchRepository(request(plan, "fetch")), (error) => error === denial); assert.equal(rejected, 1);
}));
test("replaced Git directory identity refuses a saved plan without fetching", async () => fixture(async (_root, _seed, first) => {
  const real = createGitCommandProvider(); let mutations = 0;
  const service = make({ ...real, run: async (input) => { if (input.trust === "user-action") mutations++; return real.run(input); } });
  const plan = await service.inspectBatchRepository({ workspacePath: first });
  await rename(join(first, ".git"), join(first, ".old-git")); await git(first, "init", "-q", "-b", "main");
  assert.equal((await service.runBatchRepository(request(plan, "fetch"))).status, "refused"); assert.equal(mutations, 0);
}));
test("a timed-out admitted command produces one bounded failure and no retry; overlap is refused", async () => fixture(async (_root, _seed, first) => {
  const real = createGitCommandProvider(); let mutations = 0, release!: () => void, started!: () => void;
  const admitted = new Promise<void>((resolve) => { started = resolve; }), waiting = new Promise<void>((resolve) => { release = resolve; });
  const service = make({ ...real, run: async (input) => {
    if (input.trust !== "user-action") return real.run(input);
    mutations++; started(); await waiting;
    return { binaryPath: "git", cwd: input.cwd, args: input.args, stdout: "", stderr: "private remote credentials must not escape", exitCode: null, signal: "SIGTERM", durationMs: 60_000, timedOut: true, outputTruncated: false };
  } });
  const plan = await service.inspectBatchRepository({ workspacePath: first }), firstRun = service.runBatchRepository(request(plan, "fetch"));
  await admitted;
  try { assert.equal((await service.runBatchRepository(request(plan, "fetch"))).status, "refused"); }
  finally { release(); }
  const result = await firstRun; assert.equal(result.status, "failed"); assert.match(result.message, /timed out/); assert.doesNotMatch(result.message, /private remote/); assert.equal(mutations, 1);
}));
test("unsafe local-branch fetch mappings, tag pruning and stale mapping previews are refused without a fetch", async () => fixture(async (_root, _seed, first) => {
  const real = createGitCommandProvider(); let mutations = 0;
  const service = make({ ...real, run: async (input) => { if (input.trust === "user-action") mutations++; return real.run(input); } });
  const original = await service.inspectBatchRepository({ workspacePath: first });
  await git(first, "config", "remote.origin.fetch", "+refs/heads/*:refs/heads/*");
  assert.equal((await service.runBatchRepository(request(original, "fetch"))).status, "refused");
  const unsafe = await service.inspectBatchRepository({ workspacePath: first });
  const refusal = await service.runBatchRepository(request(unsafe, "fetch")); assert.equal(refusal.status, "refused"); assert.match(refusal.message, /fetch mappings/);
  assert.equal((await service.runBatchRepository(request(unsafe, "pull"))).status, "refused");
  await git(first, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  await git(first, "config", "fetch.pruneTags", "true");
  const tags = await service.inspectBatchRepository({ workspacePath: first }); assert.equal((await service.runBatchRepository(request(tags, "fetch"))).status, "refused");
  await git(first, "config", "fetch.pruneTags", "false");
  const before = await service.inspectBatchRepository({ workspacePath: first });
  await git(first, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
  assert.equal((await service.runBatchRepository(request(before, "fetch"))).status, "refused");
  await git(first, "symbolic-ref", "refs/remotes/origin/main", "refs/heads/main");
  const symbolic = await service.inspectBatchRepository({ workspacePath: first });
  assert.equal((await service.runBatchRepository(request(symbolic, "fetch"))).status, "refused"); assert.equal(mutations, 0);
}));
