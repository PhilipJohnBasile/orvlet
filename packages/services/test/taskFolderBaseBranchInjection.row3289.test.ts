// Run with: ../../node_modules/.bin/tsx --tsconfig tsconfig.json --test test/taskFolderBaseBranchInjection.row3289.test.ts
// Row 3289 security: a client-chosen base branch must never become a Git option. Before the fix,
// baseBranch "--upload-pack=<command>" with startFromOrigin reached `git fetch origin <baseBranch>`
// and Git ran the command. CPU-only, real temporary repositories, a local-path origin.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isSafeGitRefName } from "@orvlet/shared";
import { taskFolderLaunchRequestSchema } from "@orvlet/shared/task-folders";
import { createGitCommandProvider, type GitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import { attachRepositoryToTaskFolder, createTaskFolder, createTaskFolderStore } from "../src/workspace/index.js";

const gitProvider = createGitCommandProvider();

/** Fixture setup only: plain Git, so a local-path origin can be cloned. */
async function git(cwd: string, args: string[]): Promise<void> {
  await promisify(execFile)("git", args, { cwd });
}

async function exists(path: string): Promise<boolean> {
  return await access(path).then(() => true, () => false);
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row3289-inject-")));
  const origin = join(root, "origin");
  await mkdir(origin);
  await git(origin, ["init", "-q", "-b", "main"]);
  await git(origin, ["config", "user.email", "row3289@example.test"]);
  await git(origin, ["config", "user.name", "Row 3289"]);
  await writeFile(join(origin, "README.md"), "# origin\n");
  await git(origin, ["add", "."]);
  await git(origin, ["commit", "-q", "-m", "init"]);
  const project = join(root, "project");
  await git(root, ["clone", "-q", "--", origin, project]);
  const marker = join(root, "PWNED");
  const store = createTaskFolderStore({ filePath: join(root, "home", ".orvlet", "v2", "task-folders.json") });
  return { root, origin, project, marker, store, worktreesRootDir: join(root, "worktrees"), cleanup: () => rm(root, { recursive: true, force: true }) };
}

/** Records every Git command line, so the test sees what reached Git. */
function recording(inner: GitCommandProvider, calls: string[][]): GitCommandProvider {
  return { ...inner, run: (request) => { calls.push([...request.args]); return inner.run(request); } };
}

test("an injected baseBranch is refused by the schema and by the service, and runs nothing", async () => {
  const env = await fixture();
  try {
    const baseBranch = `--upload-pack=touch ${env.marker}; git-upload-pack`;
    assert.equal(isSafeGitRefName(baseBranch), false);
    assert.equal(taskFolderLaunchRequestSchema.safeParse({ taskId: "t1", workspacePath: env.project, branch: "task-a", baseBranch, startFromOrigin: true }).success, false);
    await assert.rejects(createTaskFolder({ taskId: "t1", workspacePath: env.project, branch: "task-a", baseBranch, startFromOrigin: true }, { store: env.store, worktreesRootDir: env.worktreesRootDir }));
    assert.equal(await exists(env.marker), false, "Git ran the injected command");

    // attach has no schema of its own on the bridge path: the service checks the value itself.
    const created = await createTaskFolder({ taskId: "t2", workspacePath: env.project, branch: "task-b", repositories: [env.project] }, { store: env.store, worktreesRootDir: env.worktreesRootDir });
    assert.equal(created.repositories.length, 1);
    await assert.rejects(
      attachRepositoryToTaskFolder({ taskId: "t2", workspacePath: env.project, repositoryPath: env.origin, baseBranch, startFromOrigin: true }, { store: env.store, worktreesRootDir: env.worktreesRootDir }),
      /not a valid Git base branch name/u,
    );
    assert.equal(await exists(env.marker), false, "Git ran the injected command");
  } finally {
    await env.cleanup();
  }
});

test("a valid baseBranch is fetched after --end-of-options and worktree paths follow --", async () => {
  const env = await fixture();
  try {
    const calls: string[][] = [];
    const created = await createTaskFolder(
      { taskId: "t3", workspacePath: env.project, branch: "task-c", baseBranch: "main", startFromOrigin: true },
      { store: env.store, worktreesRootDir: env.worktreesRootDir, gitCommandProvider: recording(gitProvider, calls) },
    );
    assert.equal(created.baseBranch, "main");
    const fetch = calls.find((args) => args[0] === "fetch");
    assert.deepEqual(fetch, ["fetch", "--quiet", "--end-of-options", "origin", "main"]);
    const add = calls.find((args) => args[0] === "worktree" && args[1] === "add");
    assert.ok(add && add.indexOf("--") > 0 && add.indexOf("--") < add.length - 2, `worktree add without --: ${add?.join(" ")}`);
    for (const args of calls.filter((entry) => entry[0] === "rev-parse" && entry.includes("--verify"))) {
      assert.ok(args.includes("--end-of-options"), `rev-parse without --end-of-options: ${args.join(" ")}`);
    }
  } finally {
    await env.cleanup();
  }
});

test("the hardened runner refuses a program-running option in any Git argument slot", async () => {
  const env = await fixture();
  try {
    const injected = `--upload-pack=touch ${env.marker}; git-upload-pack`;
    for (const args of [["fetch", "--quiet", "origin", injected], ["ls-remote", injected, "origin"], ["pull", injected], ["rebase", `-xtouch ${env.marker}`, "main"], ["log", `--output=${env.marker}`, "-1"]]) {
      await assert.rejects(gitProvider.run({ cwd: env.project, args, trust: "user-action" }), /Git was not run/u, args.join(" "));
    }
    assert.equal(await exists(env.marker), false, "Git ran or wrote the injected value");
    // After the end of options the same text is only a name, and Git refuses it as one.
    const safe = await gitProvider.run({ cwd: env.project, args: ["fetch", "--quiet", "--end-of-options", "origin", injected], trust: "user-action" });
    assert.notEqual(safe.exitCode, 0);
    assert.equal(await exists(env.marker), false);
  } finally {
    await env.cleanup();
  }
});

test("isSafeGitRefName follows check-ref-format and refuses options", () => {
  for (const good of ["main", "feature/x", "origin/main", "refs/heads/main", "release-1.2", "HEAD"]) assert.equal(isSafeGitRefName(good), true, good);
  for (const bad of ["-x", "--upload-pack=x", "a..b", "a b", "a~1", "a^", "a:b", "x.lock", "a//b", "/a", "a/", "a.", "@", "a@{0}", ".hidden", "a\0b", ""]) {
    assert.equal(isSafeGitRefName(bad), false, JSON.stringify(bad));
  }
});
