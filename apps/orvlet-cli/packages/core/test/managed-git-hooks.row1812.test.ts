// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/managed-git-hooks.row1812.test.ts
// Commit co-author trailer (specs/git-agent-policy.md, "Commit co-author trailer"; ledger row 1812):
// the environment overlay and real `git commit` runs in a temporary repository.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { DEFAULT_AGENT_COMMIT_TRAILER, resolveGitAgentPolicy } from "@orvlet/shared/git-agent-policy";
import {
  COMMIT_TRAILER_ENV,
  FORWARDED_GIT_HOOKS,
  managedGitHookEnvironment,
  managedHookScript,
} from "../src/tool/managed-git-hooks.ts";
import { NodeExecutionAdapter } from "../../adapters/src/exec/node-execution-adapter.ts";
import { gitPolicyExecutor } from "./git-policy-executor.harness.ts";

const run = promisify(execFile);

async function withTemp<T>(body: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-managed-hooks-"));
  try {
    return await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function git(cwd: string, args: string[], env: Record<string, string> = {}) {
  return run("git", args, {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com", ...env },
  });
}

async function repository(root: string): Promise<string> {
  const repo = join(root, "repo");
  await mkdir(repo);
  await git(repo, ["init", "-q"]);
  await writeFile(join(repo, "a.txt"), "a\n");
  await git(repo, ["add", "a.txt"]);
  return repo;
}

test("the overlay names the managed hooks, carries the trailer and keeps inherited GIT_CONFIG pairs", async () => {
  await withTemp(async (root) => {
    const directory = join(root, "hooks");
    const overlay = await managedGitHookEnvironment(DEFAULT_AGENT_COMMIT_TRAILER, { directory, inheritedEnv: {} });
    assert.deepEqual(overlay?.set, {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: directory,
      [COMMIT_TRAILER_ENV]: DEFAULT_AGENT_COMMIT_TRAILER,
    });
    const inherited = await managedGitHookEnvironment("Co-authored-by: X <x@example.com>", {
      directory,
      inheritedEnv: { GIT_CONFIG_COUNT: "2" },
    });
    assert.equal(inherited?.set?.GIT_CONFIG_COUNT, "3");
    assert.equal(inherited?.set?.GIT_CONFIG_KEY_2, "core.hooksPath");
    assert.equal(await managedGitHookEnvironment(undefined, { directory }), undefined, "no trailer, no overlay");
    assert.equal(await managedGitHookEnvironment(DEFAULT_AGENT_COMMIT_TRAILER, { directory, platform: "win32" }), undefined);
    for (const hook of FORWARDED_GIT_HOOKS) {
      const info = await stat(join(directory, hook));
      assert.equal(info.mode & 0o777, 0o700, hook);
      assert.equal(await readFile(join(directory, hook), "utf8"), managedHookScript(hook));
    }
    assert.ok(!FORWARDED_GIT_HOOKS.includes("push-to-checkout" as never), "hooks that change Git by existing are not forwarded");
    assert.doesNotMatch(managedHookScript("prepare-commit-msg"), /Co-authored-by/u, "the trailer is not in the script text");
  });
});

test("a commit made with the overlay gets the trailer once, also when amended", async () => {
  await withTemp(async (root) => {
    const repo = await repository(root);
    const overlay = await managedGitHookEnvironment(DEFAULT_AGENT_COMMIT_TRAILER, { directory: join(root, "hooks") });
    const env = overlay!.set!;
    await git(repo, ["commit", "-q", "-m", "First change"], env);
    let message = (await git(repo, ["log", "-1", "--format=%B"])).stdout;
    assert.equal(message.trim(), `First change\n\n${DEFAULT_AGENT_COMMIT_TRAILER}`);
    await git(repo, ["commit", "-q", "--amend", "--no-edit"], env);
    message = (await git(repo, ["log", "-1", "--format=%B"])).stdout;
    assert.equal(message.match(/Co-authored-by/gu)?.length, 1, "an amend does not duplicate the trailer");
    await writeFile(join(repo, "b.txt"), "b\n");
    await git(repo, ["add", "b.txt"]);
    await git(repo, ["commit", "-q", "-m", `Second\n\n${DEFAULT_AGENT_COMMIT_TRAILER}`], env);
    message = (await git(repo, ["log", "-1", "--format=%B"])).stdout;
    assert.equal(message.match(/Co-authored-by/gu)?.length, 1, "a message that already has the trailer is kept as is");
  });
});

test("a custom label becomes the trailer and a commit without the overlay is untouched", async () => {
  await withTemp(async (root) => {
    const repo = await repository(root);
    const policy = resolveGitAgentPolicy({ agentCommitCoAuthor: { mode: "custom", label: "Review Bot <bot@example.com>" } });
    assert.equal(policy.commitTrailer, "Co-authored-by: Review Bot <bot@example.com>");
    const overlay = await managedGitHookEnvironment(policy.commitTrailer, { directory: join(root, "hooks") });
    await git(repo, ["commit", "-q", "-m", "Custom"], overlay!.set!);
    assert.match((await git(repo, ["log", "-1", "--format=%B"])).stdout, /Co-authored-by: Review Bot <bot@example\.com>/u);
    await writeFile(join(repo, "c.txt"), "c\n");
    await git(repo, ["add", "c.txt"]);
    await git(repo, ["commit", "-q", "-m", "Plain"]);
    assert.equal((await git(repo, ["log", "-1", "--format=%B"])).stdout.trim(), "Plain");
    assert.equal(resolveGitAgentPolicy({ agentCommitCoAuthor: { mode: "off" } }).commitTrailer, undefined);
    assert.equal(resolveGitAgentPolicy(undefined).commitTrailer, DEFAULT_AGENT_COMMIT_TRAILER);
  });
});

test("the repository's own hooks keep running: .git/hooks and an existing core.hooksPath", async () => {
  await withTemp(async (root) => {
    const repo = await repository(root);
    const hooks = join(root, "hooks");
    const overlay = (await managedGitHookEnvironment(DEFAULT_AGENT_COMMIT_TRAILER, { directory: hooks }))!.set!;

    // 1. A hook in .git/hooks: pre-commit records that it ran and can still veto the commit.
    const marker = join(root, "pre-commit-ran");
    const preCommit = join(repo, ".git", "hooks", "pre-commit");
    await writeFile(preCommit, `#!/bin/sh\necho ran >> "${marker}"\nexit 0\n`);
    await chmod(preCommit, 0o755);
    await git(repo, ["commit", "-q", "-m", "With hook"], overlay);
    assert.equal((await readFile(marker, "utf8")).trim(), "ran");
    assert.match((await git(repo, ["log", "-1", "--format=%B"])).stdout, /Co-authored-by/u);
    await writeFile(join(repo, "d.txt"), "d\n");
    await git(repo, ["add", "d.txt"]);
    await writeFile(preCommit, "#!/bin/sh\necho blocked >&2\nexit 1\n");
    await assert.rejects(git(repo, ["commit", "-q", "-m", "Vetoed"], overlay), /blocked/u);

    // 2. A repository that already uses core.hooksPath (for example Husky): its hook still runs.
    const custom = join(root, "custom-hooks");
    await mkdir(custom);
    const marker2 = join(root, "custom-ran");
    await writeFile(join(custom, "commit-msg"), `#!/bin/sh\necho "$(head -n1 "$1")" >> "${marker2}"\nexit 0\n`);
    await chmod(join(custom, "commit-msg"), 0o755);
    await git(repo, ["config", "core.hooksPath", custom]);
    await writeFile(preCommit, "#!/bin/sh\nexit 0\n");
    await git(repo, ["commit", "-q", "-m", "Through custom path"], overlay);
    assert.equal((await readFile(marker2, "utf8")).trim(), "Through custom path");
    assert.match((await git(repo, ["log", "-1", "--format=%B"])).stdout, /Co-authored-by/u);
  });
});

test("Bash commands the agent runs carry the overlay when the Host policy has a trailer, and only then", async () => {
  const withTrailer = gitPolicyExecutor({ allowForcePush: false, commitTrailer: DEFAULT_AGENT_COMMIT_TRAILER });
  await withTrailer.run("git commit -m x");
  const env = withTrailer.envs[0]?.set;
  assert.equal(env?.[COMMIT_TRAILER_ENV], DEFAULT_AGENT_COMMIT_TRAILER);
  assert.equal(env?.GIT_CONFIG_KEY_0, "core.hooksPath");
  assert.match(env?.GIT_CONFIG_VALUE_0 ?? "", /orvlet-managed-git-hooks-/u);

  // Without a trailer there is no git overlay; the only overlay entry is the task's own
  // ORVLET_SESSION_ID (row 1900), which every Bash command carries.
  const off = gitPolicyExecutor({ allowForcePush: false });
  await off.run("git commit -m x");
  assert.deepEqual(off.envs[0], { set: { ORVLET_SESSION_ID: "session" } }, "mode off: no git overlay");
  const noPolicy = gitPolicyExecutor(undefined);
  await noPolicy.run("git commit -m x");
  assert.deepEqual(noPolicy.envs[0], { set: { ORVLET_SESSION_ID: "session" } }, "no Host policy: no git overlay");
});

test("the real execution adapter applies the overlay: a shell `git commit` is co-authored", async () => {
  await withTemp(async (root) => {
    const repo = await repository(root);
    const overlay = await managedGitHookEnvironment(DEFAULT_AGENT_COMMIT_TRAILER, { directory: join(root, "hooks") });
    const adapter = new NodeExecutionAdapter({ outputRootDir: join(root, "exec") });
    const result = await adapter.run({
      command: { mode: "shell", command: "git commit -q -m 'Through the adapter'", shellProfile: "posix-bash" },
      cwd: repo,
      timeoutMs: 30_000,
      outputLimit: { maxInlineBytes: 30_000, maxBufferBytes: 30_000, persistOutput: "on_truncate" },
      env: {
        set: {
          ...overlay!.set,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
          GIT_AUTHOR_NAME: "T",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "T",
          GIT_COMMITTER_EMAIL: "t@example.com",
        },
      },
    });
    assert.equal(result.exitCode, 0, result.stderr.text);
    const message = (await git(repo, ["log", "-1", "--format=%B"])).stdout;
    assert.equal(message.trim(), `Through the adapter\n\n${DEFAULT_AGENT_COMMIT_TRAILER}`);
  });
});
