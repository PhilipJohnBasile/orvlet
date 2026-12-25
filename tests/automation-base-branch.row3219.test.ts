// Run with: pnpm exec tsx --test tests/automation-base-branch.row3219.test.ts
// A scheduled task's optional base branch (ledger row 3219; specs/scheduled-tasks.md, "Base branch"): the real
// AutomationRepo stores, reads, clears and refuses it, and the run preparation makes a real git worktree from it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { baseBranchProblem } from "../packages/shared/src/automation-types.ts";
import { AutomationRepo } from "../packages/services/src/session/automationRepo.ts";
import { AutomationService } from "../packages/services/src/session/automationService.ts";
import { prepareBaseBranchRunWorkspace, readCronRunStoredBinding } from "../packages/desktop/src/host/cronRunTask.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" });

async function withRepo(run: (service: AutomationService, repo: AutomationRepo, dir: string) => Promise<void>) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-base-branch-")));
  const repo = new AutomationRepo(join(dir, "tasks-index.sqlite"));
  try {
    await run(new AutomationService(repo, join(dir, "skills")), repo, dir);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("branch names: plain refs pass, unsafe ones are refused", () => {
  for (const ok of ["main", "release/1.2", "origin/main", "v1.0.0"]) assert.equal(baseBranchProblem(ok), null, ok);
  for (const bad of ["", "a b", "-x", "a..b", "a~1", "a^", "a:b", "a?", "a*", "a[", "a\\b", "x.lock", "dir/", "x".repeat(201)]) assert.notEqual(baseBranchProblem(bad), null, JSON.stringify(bad));
});

test("the repository stores, lists, keeps, clears and refuses a base branch", async () => {
  await withRepo(async (service, repo, dir) => {
    const created = await service.create({ title: "T", cronExpr: "0 3 * * *", prompt: "p", workspacePath: dir, recurring: true, baseBranch: " release " });
    assert.equal(created.baseBranch, "release");
    assert.equal((await repo.get(created.automationId))?.baseBranch, "release");
    assert.equal((await readCronRunStoredBinding(repo, created.automationId, created.workspaceKey)).baseBranch, "release");
    const kept = await service.update(created.automationId, { title: "T2" }, { workspacePath: dir });
    assert.equal(kept?.baseBranch, "release", "an unrelated edit keeps the branch");
    const changed = await service.update(created.automationId, { baseBranch: "develop" }, { workspacePath: dir });
    assert.equal(changed?.baseBranch, "develop");
    const cleared = await service.update(created.automationId, { baseBranch: "" }, { workspacePath: dir });
    assert.equal(cleared?.baseBranch, undefined);
    const plain = await service.create({ title: "P", cronExpr: "0 3 * * *", prompt: "p", workspacePath: dir, recurring: true });
    assert.equal(plain.baseBranch, undefined, "existing tasks have no base branch");
    await assert.rejects(service.create({ title: "B", cronExpr: "0 3 * * *", prompt: "p", workspacePath: dir, recurring: true, baseBranch: "a..b" }), /valid branch name/u);
    await assert.rejects(service.create({ title: "B", cronExpr: "0 3 * * *", prompt: "p", workspacePath: dir, recurring: true, baseBranch: "main", targetTaskId: "task-1" }), /no base branch/u);
  });
});

test("a run is prepared in a real worktree made from the branch; a missing branch throws and leaves the project alone", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-base-branch-git-")));
  try {
    git(dir, "init", "-q", "-b", "main");
    await writeFile(join(dir, "a.txt"), "main\n");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-q", "-m", "init");
    git(dir, "checkout", "-q", "-b", "rel");
    await writeFile(join(dir, "only-rel.txt"), "x\n");
    git(dir, "add", "only-rel.txt");
    git(dir, "commit", "-q", "-m", "rel");
    git(dir, "checkout", "-q", "main");
    const createWorktree = async (request: { workspacePath: string; baseRef: string; title: string }) => {
      const path = join(dir, "..", `wt-${Date.now()}`);
      git(request.workspacePath, "worktree", "add", "-q", "-b", `sched-${Date.now()}`, path, request.baseRef);
      return { worktreePath: path };
    };
    const path = await prepareBaseBranchRunWorkspace({ baseBranch: "rel", title: "T", workspacePath: dir, createWorktree });
    assert.ok(existsSync(join(path, "only-rel.txt")));
    assert.ok(!existsSync(join(dir, "only-rel.txt")));
    await assert.rejects(prepareBaseBranchRunWorkspace({ baseBranch: "nope", title: "T", workspacePath: dir, createWorktree }), /nope could not be checked out/u);
    await assert.rejects(prepareBaseBranchRunWorkspace({ baseBranch: "rel", title: "T", workspacePath: dir, workspaceIdentity: "ssh://host/x", createWorktree }), /local projects only/u);
    git(dir, "worktree", "remove", "--force", path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
