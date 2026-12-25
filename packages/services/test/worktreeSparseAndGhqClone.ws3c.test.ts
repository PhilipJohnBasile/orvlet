// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Unit tests for per-request worktree sparseCheckout cone application + path-traversal refusal
// and ghq-style clone layout resolution + real temp-repo cloning (specs/forge-files-worktree-dx.md).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { promisify } from "node:util";
import { resolveGhqClonePath, type CloneStatus } from "@orvlet/shared";
import { createRepositoryCloneService } from "../src/git/repositoryClone.js";
import { createGitWorktreeService, GitWorktreeRequestError } from "../src/git/worktreeService.js";
import { commitFiles, git, initRepo, makeTempDir, useFixtureGitEnvironment } from "./fixtures/gitRepoFixture.js";

const execFileAsync = promisify(execFile);
const cleanupRoots: string[] = [];

after(async () => {
  for (const root of cleanupRoots) await rm(root, { recursive: true, force: true });
});

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

test("worktree create honors per-request sparseCheckout cone patterns and refuses unsafe paths", async (t) => {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-wt-sparse-ws3c-");
  t.after(async () => {
    restore();
    await temp.cleanup();
  });

  const repo = await initRepo(join(temp.path, "repo"));
  await git(repo, "config", "commit.gpgsign", "false");
  await commitFiles(repo, "initial", {
    "README.md": "root\n",
    "packages/web/index.ts": "web\n",
    "packages/api/index.ts": "api\n",
    "packages/unused/index.ts": "unused\n",
    "docs/guide.md": "guide\n",
  });
  const managedRoot = join(temp.path, "managed");
  const service = createGitWorktreeService({ managedRoot: () => managedRoot });

  const created = await service.create({
    workspacePath: repo,
    taskId: "cone-only",
    sparseCheckout: ["packages/web", "packages/api/"],
  });
  assert.equal(created.sparseCheckout?.status, "applied");
  assert.deepEqual(created.sparseCheckout?.paths, ["packages/web", "packages/api"]);
  assert.equal(await readFile(join(created.worktreePath, "README.md"), "utf8"), "root\n");
  assert.equal(await readFile(join(created.worktreePath, "packages/web/index.ts"), "utf8"), "web\n");
  assert.equal(await readFile(join(created.worktreePath, "packages/api/index.ts"), "utf8"), "api\n");
  assert.equal(await exists(join(created.worktreePath, "packages/unused")), false);
  assert.equal(await exists(join(created.worktreePath, "docs")), false);
  assert.equal(await git(created.worktreePath, "sparse-checkout", "list"), "packages/api\npackages/web");

  // Parent checkout remains full and unaffected
  assert.equal(await readFile(join(repo, "docs/guide.md"), "utf8"), "guide\n");

  // Unsafe / traversal / option-injection / glob patterns must be refused before creating anything
  const unsafeCases = [
    ["../outside"],
    ["packages/../secret"],
    ["/etc/passwd"],
    ["--no-cone"],
    ["-evil"],
    ["packages/*"],
    ["packages/web;rm"],
    ["packages/$(whoami)"],
    [".git"],
    [""],
  ];
  for (let index = 0; index < unsafeCases.length; index += 1) {
    const bad = unsafeCases[index]!;
    const taskId = `refused-${index}`;
    await assert.rejects(
      service.create({ workspacePath: repo, taskId, sparseCheckout: bad }),
      (error: unknown) =>
        error instanceof GitWorktreeRequestError && /Invalid sparse checkout path/u.test(error.message),
      `expected refusal for ${JSON.stringify(bad)}`,
    );
  }

  // Verify explicitly that traversal and leading-option paths created NO worktree directory
  await assert.rejects(
    service.create({ workspacePath: repo, taskId: "no-dir-traversal", sparseCheckout: ["a/../../escape"] }),
    GitWorktreeRequestError,
  );
  await assert.rejects(
    service.create({ workspacePath: repo, taskId: "no-dir-flag", sparseCheckout: ["-c"] }),
    GitWorktreeRequestError,
  );
  const listed = await service.list({ workspacePath: repo });
  assert.equal(listed.worktrees.length, 2, "only main checkout + cone-only worktree exist");
});

test("resolveGhqClonePath resolves HTTPS, SSH, SCP, explicit ports, and subgroups deterministically", () => {
  const cases: Array<[string, string, string]> = [
    [
      "/Users/dev/src",
      "https://github.com/Orvlet/orvlet.git",
      "/Users/dev/src/github.com/Orvlet/orvlet",
    ],
    [
      "/Users/dev/src/",
      "https://GitLab.Example.com:8443/team/platform/sub/service.git",
      "/Users/dev/src/gitlab.example.com/team/platform/sub/service",
    ],
    [
      "/Users/dev/src",
      "ssh://git@codeberg.org:2222/alice/notes.git",
      "/Users/dev/src/codeberg.org/alice/notes",
    ],
    [
      "/Users/dev/src",
      "git@github.com:org/repo.git",
      "/Users/dev/src/github.com/org/repo",
    ],
    [
      "/Users/dev/src",
      "git@gitlab.internal:grp/sub/pkg",
      "/Users/dev/src/gitlab.internal/grp/sub/pkg",
    ],
  ];
  for (const [root, url, expected] of cases) {
    const resolved = resolveGhqClonePath(root, url);
    assert.equal(resolved.ok, true, `${url}: ${resolved.ok ? "" : resolved.reason}`);
    if (resolved.ok) {
      assert.equal(resolved.destination, expected);
    }
  }
});

test("resolveGhqClonePath refuses path traversal, option-like segments, missing owner, and invalid roots", () => {
  const invalidCases: Array<[string, string]> = [
    ["relative/root", "https://github.com/org/repo.git"],
    ["/Users/dev/../etc", "https://github.com/org/repo.git"],
    ["-root", "https://github.com/org/repo.git"],
    ["/Users/dev/src", "https://github.com/org/../escape.git"],
    ["/Users/dev/src", "https://github.com/org/%2e%2e/escape.git"],
    ["/Users/dev/src", "https://github.com/org/a%2fb.git"],
    ["/Users/dev/src", "git@github.com:org/../escape.git"],
    ["/Users/dev/src", "git@github.com:-org/repo.git"],
    ["/Users/dev/src", "https://github.com/org/-repo.git"],
    ["/Users/dev/src", "https://github.com/onlyrepo.git"],
    ["/Users/dev/src", "file:///tmp/org/repo.git"],
    ["/Users/dev/src", "ext::sh"],
  ];
  for (const [root, url] of invalidCases) {
    const resolved = resolveGhqClonePath(root, url);
    assert.equal(resolved.ok, false, `expected refusal for root=${root} url=${url}`);
  }
});

async function waitForClone(
  service: ReturnType<typeof createRepositoryCloneService>,
  cloneId: string,
): Promise<CloneStatus> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const status = await service.getCloneStatus({ cloneId });
    assert.ok(status);
    if (status.state !== "running") return status;
    await new Promise((done) => setTimeout(done, 20));
  }
  assert.fail("clone timed out");
}

test("repositoryClone service supports optional ghq layout on a real bare repository", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-ghq-clone-ws3c-"));
  cleanupRoots.push(root);
  const work = join(root, "source");
  const bare = join(root, "origin.git");
  const cloneRoot = join(root, "ghq-root");
  await mkdir(work);
  await mkdir(cloneRoot);
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: work, env: gitEnv });
  await writeFile(join(work, "hello.txt"), "hello ghq\n");
  await execFileAsync("git", ["add", "."], { cwd: work, env: gitEnv });
  await execFileAsync("git", ["commit", "-q", "-m", "init"], { cwd: work, env: gitEnv });
  await execFileAsync("git", ["clone", "-q", "--bare", work, bare], { env: gitEnv });

  const service = createRepositoryCloneService({
    allowFileProtocolForTesting: true,
    cloneSourceForTesting: () => bare,
  });

  const started = await service.cloneRepository({
    url: "https://gitlab.example.com:8443/team/sub/demo.git",
    destination: cloneRoot,
    layout: "ghq",
  });
  assert.equal(started.ok, true, started.ok ? "" : started.reason);
  const expectedDir = join(cloneRoot, "gitlab.example.com", "team", "sub", "demo");
  if (started.ok) {
    assert.equal(started.destination, expectedDir);
    const final = await waitForClone(service, started.cloneId);
    assert.equal(final.state, "succeeded", final.error);
    const files = await readdir(expectedDir);
    assert.ok(files.includes("hello.txt") && files.includes(".git"));
  }

  // Traversal URL is refused before running Git
  const refused = await service.cloneRepository({
    url: "git@github.com:org/../escape.git",
    destination: cloneRoot,
    layout: "ghq",
  });
  assert.equal(refused.ok, false);

  // Missing clone root is refused
  const missingRoot = await service.cloneRepository({
    url: "https://github.com/org/repo.git",
    destination: join(root, "missing-root"),
    layout: "ghq",
  });
  assert.equal(missingRoot.ok, false);
  await assert.rejects(stat(join(root, "missing-root")));
});
