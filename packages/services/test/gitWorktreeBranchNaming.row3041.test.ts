// Run with: pnpm exec tsx --test packages/services/test/gitWorktreeBranchNaming.row3041.test.ts
// Row 3041: model-selected and custom worktree branch names. Real temporary repositories; the model is a scripted function.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { ResolvedWorktreePreferences } from "@orvlet/shared";
import { createGitWorktreeService } from "../src/git/worktreeService.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return stdout;
}

interface Ctx {
  base: string;
  repo: string;
  managedRoot: string;
}

async function withRepo(run: (ctx: Ctx) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-worktree-settings-")));
  const repo = join(base, "repo");
  const managedRoot = join(base, "data", "worktrees");
  try {
    await mkdir(repo, { recursive: true });
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.name", "Test");
    await git(repo, "config", "user.email", "test@example.invalid");
    await git(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, "file.txt"), "line one\n");
    await writeFile(join(repo, "other.txt"), "other\n");
    await writeFile(join(repo, ".gitignore"), "ignored.log\nsecrets/\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "initial");
    await run({ base, repo, managedRoot });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}


function serviceWith(ctx: Ctx, naming: ResolvedWorktreePreferences["branchNaming"], generator?: (prompt: string) => Promise<string>, timeoutMs?: number) {
  return createGitWorktreeService({
    managedRoot: () => ctx.managedRoot,
    preferences: async () => ({ branchNaming: naming }),
    ...(generator ? { branchNameGenerator: async (input: { prompt: string }) => await generator(input.prompt) } : {}),
    ...(timeoutMs ? { branchNameTimeoutMs: timeoutMs } : {}),
  });
}

test("semantic mode uses the model's valid name and the prompt carries the task title", async () => {
  await withRepo(async (ctx) => {
    let seen = "";
    const result = await serviceWith(ctx, { mode: "semantic" }, async (prompt) => { seen = prompt; return "  `fix/login-redirect-loop`\n".trim(); }).create({
      workspacePath: ctx.repo, title: "Fix the login redirect loop", taskId: "n1",
    });
    assert.equal(result.branch, "fix/login-redirect-loop");
    assert.deepEqual(result.branchNaming, { mode: "semantic", source: "generated" });
    assert.match(seen, /Fix the login redirect loop/u);
    assert.match(seen, /feat\/, fix\//u);
    assert.equal((await git(ctx.repo, "branch", "--list", "fix/login-redirect-loop")).trim().length > 0, true);
  });
});

test("custom mode puts the instructions in the prompt", async () => {
  await withRepo(async (ctx) => {
    let seen = "";
    const result = await serviceWith(ctx, { mode: "custom", instructions: "Use the issue id ENG-42 as the namespace, lowercase." }, async (prompt) => { seen = prompt; return "ENG-42/add-login"; }).create({
      workspacePath: ctx.repo, title: "Add login", taskId: "n2",
    });
    assert.equal(result.branch, "ENG-42/add-login");
    assert.match(seen, /Use the issue id ENG-42 as the namespace, lowercase\./u);
  });
});

test("falls back to the static-prefix branch when generation fails, times out, is invalid or the name is taken", async () => {
  await withRepo(async (ctx) => {
    await git(ctx.repo, "branch", "feat/taken");
    const cases: Array<[string, () => Promise<string>, number | undefined]> = [
      ["throws", async () => { throw new Error("model offline"); }, undefined],
      ["invalid", async () => "Here is a name: feat/x y", undefined],
      ["multi-line", async () => "feat/a\nfeat/b", undefined],
      ["taken", async () => "feat/taken", undefined],
      ["timeout", () => new Promise<string>(() => undefined), 50],
    ];
    for (const [label, generator, timeoutMs] of cases) {
      const result = await serviceWith(ctx, { mode: "semantic" }, generator, timeoutMs).create({
        workspacePath: ctx.repo, title: "Add feature", taskId: `f-${label}`,
      });
      assert.match(result.branch, /^orvlet\/add-feature/u, `${label}: ${result.branch}`);
      assert.equal(result.branchNaming?.source, "fallback", label);
      assert.ok(result.branchNaming?.message, label);
    }
  });
});

test("prefix mode never calls the model", async () => {
  await withRepo(async (ctx) => {
    let calls = 0;
    const result = await serviceWith(ctx, { mode: "prefix" }, async () => { calls += 1; return "feat/x"; }).create({
      workspacePath: ctx.repo, title: "Add feature", taskId: "p0",
    });
    assert.equal(calls, 0);
    assert.equal(result.branch, "orvlet/add-feature");
    assert.equal(result.branchNaming, undefined);
  });
});
