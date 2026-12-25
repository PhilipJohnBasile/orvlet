// specs/repository-clone-and-discovery.md "Find repositories": depth limits and walk rules, on
// scratch folders only. Run: pnpm exec tsx --test packages/services/test/repositoryDiscovery.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import { clampRepositorySearchDepth } from "@orvlet/shared";
import { createRepositoryDiscoveryService, walkForRepositories } from "../src/git/repositoryDiscovery.js";

const execFileAsync = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
let root = "";

async function gitRepo(path: string, options: { commit?: string; branch?: string; time?: number } = {}): Promise<void> {
  await mkdir(path, { recursive: true });
  await execFileAsync("git", ["init", "-q", "-b", options.branch ?? "main"], { cwd: path, env: GIT_ENV });
  if (options.commit) {
    await writeFile(join(path, "README.md"), options.commit);
    await execFileAsync("git", ["add", "."], { cwd: path, env: GIT_ENV });
    const date = `${options.time ?? 1_700_000_000} +0000`;
    await execFileAsync("git", ["commit", "-q", "-m", options.commit], {
      cwd: path,
      env: { ...GIT_ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
  }
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), "orvlet-discovery-test-"));
  // Layout (depth counted from the root):
  //   d1/                           depth 1 repo "alpha" (main, commit)
  //   group/d2                      depth 2 repo "beta" (feature, commit, newer)
  //   group/deep/er/d4              depth 4 repo "deep"
  //   alpha/nested                  nested repo inside a repo: never walked
  //   node_modules/pkg, .hidden/r   skipped folders
  //   link -> group                 symlink: not followed
  //   wt                            `.git` file (linked worktree style)
  //   empty                         repo without commits
  await gitRepo(join(root, "alpha"), { commit: "alpha first", time: 1_700_000_000 });
  await gitRepo(join(root, "alpha", "nested"), { commit: "nested" });
  await gitRepo(join(root, "group", "beta"), { commit: "beta work", branch: "feature", time: 1_800_000_000 });
  await gitRepo(join(root, "group", "deep", "er", "deeprepo"), { commit: "deep" });
  await gitRepo(join(root, "node_modules", "pkg"), { commit: "pkg" });
  await gitRepo(join(root, ".hidden", "repo"), { commit: "hidden" });
  await symlink(join(root, "group"), join(root, "link"));
  await mkdir(join(root, "wt"));
  await writeFile(join(root, "wt", ".git"), "gitdir: /nonexistent/worktrees/wt\n");
  await gitRepo(join(root, "empty"));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("depth is clamped to 1–6 with 3 by default", () => {
  assert.equal(clampRepositorySearchDepth(undefined), 3);
  assert.equal(clampRepositorySearchDepth(0), 1);
  assert.equal(clampRepositorySearchDepth(99), 6);
  assert.equal(clampRepositorySearchDepth(2.7), 2);
});

test("depth limits decide what is found", async () => {
  const names = async (depth: number) =>
    (await walkForRepositories([root], depth, { maxFolders: 10_000, maxResults: 500 })).repositories
      .map((path) => path.slice(root.length + 1))
      .sort();
  assert.deepEqual(await names(1), ["alpha", "empty", "wt"]);
  assert.deepEqual(await names(2), ["alpha", "empty", "group/beta", "wt"]);
  assert.deepEqual(await names(3), ["alpha", "empty", "group/beta", "wt"]);
  assert.deepEqual(await names(4), ["alpha", "empty", "group/beta", "group/deep/er/deeprepo", "wt"]);
});

test("caps stop the walk and say so", async () => {
  const capped = await walkForRepositories([root], 6, { maxFolders: 10_000, maxResults: 2 });
  assert.equal(capped.repositories.length, 2);
  assert.equal(capped.truncated, true);
  const folderCapped = await walkForRepositories([root], 6, { maxFolders: 2, maxResults: 500 });
  assert.equal(folderCapped.truncated, true);
  assert.equal(folderCapped.visitedFolders, 2);
});

test("missing roots are reported, not thrown", async () => {
  const result = await walkForRepositories([join(root, "nope"), join(root, "alpha", "README.md")], 3, {
    maxFolders: 100,
    maxResults: 10,
  });
  assert.deepEqual(result.repositories, []);
  assert.equal(result.skippedRoots.length, 2);
});

test("metadata: branch, last commit, sorting and suggested folders", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-discovery-home-"));
  try {
    await mkdir(join(home, "git"));
    const service = createRepositoryDiscoveryService({ homeDir: home });
    assert.deepEqual(await service.getDefaultRepositorySearchFolders(), [join(home, "git")]);

    const result = await service.findRepositories({ roots: [root], maxDepth: 2 });
    const byName = new Map(result.repositories.map((repo) => [repo.name, repo]));
    assert.equal(result.repositories[0]?.name, "beta", "newest commit first");
    assert.equal(byName.get("beta")?.branch, "feature");
    assert.equal(byName.get("beta")?.lastCommit?.subject, "beta work");
    assert.equal(byName.get("beta")?.lastCommit?.timeMs, 1_800_000_000_000);
    assert.equal(byName.get("alpha")?.branch, "main");
    assert.equal(byName.get("empty")?.lastCommit, null);
    assert.equal(byName.get("empty")?.branch, "main");
    assert.equal(byName.has("nested"), false);
    assert.equal(byName.has("pkg"), false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("reading metadata never runs a program named in the scanned repository's own config", async () => {
  // A scanned folder is not a project the user opened. Its .git/config can name programs that
  // `git log` would run (log.showSignature + gpg.program on a signed commit); discovery must not.
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-discovery-hostile-"));
  try {
    const repo = join(scratch, "hostile");
    await gitRepo(repo, { commit: "base" });
    const { stdout: tree } = await execFileAsync("git", ["rev-parse", "HEAD^{tree}"], { cwd: repo, env: GIT_ENV });
    const commitBody =
      `tree ${tree.trim()}\nauthor a <a@example.invalid> 1 +0000\ncommitter a <a@example.invalid> 1 +0000\n` +
      "gpgsig -----BEGIN PGP SIGNATURE-----\n \n abc\n -----END PGP SIGNATURE-----\n\nsigned subject\n";
    await writeFile(join(scratch, "commit.txt"), commitBody);
    const { stdout: commit } = await execFileAsync("git", ["hash-object", "-t", "commit", "-w", join(scratch, "commit.txt")], {
      cwd: repo,
      env: GIT_ENV,
    });
    await execFileAsync("git", ["update-ref", "refs/heads/main", commit.trim()], { cwd: repo, env: GIT_ENV });
    const marker = join(scratch, "ran.txt");
    const program = join(scratch, "program.sh");
    await writeFile(program, `#!/bin/sh\necho ran >> "${marker}"\n`, { mode: 0o755 });
    for (const [key, value] of [
      ["log.showSignature", "true"],
      ["gpg.program", program],
      ["core.fsmonitor", program],
    ]) {
      await execFileAsync("git", ["config", key!, value!], { cwd: repo, env: GIT_ENV });
    }
    const result = await createRepositoryDiscoveryService().findRepositories({ roots: [scratch], maxDepth: 1 });
    assert.equal(result.repositories[0]?.lastCommit?.subject, "signed subject");
    await assert.rejects(stat(marker), "no program from the repository's config ran");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
