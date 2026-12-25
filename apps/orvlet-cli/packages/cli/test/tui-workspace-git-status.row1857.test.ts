// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/tui-workspace-git-status.row1857.test.ts
// Status line Git facts (specs/tui.md, "Status line"; ledger row 1857): the branch, the changes against the
// branch's base and the pull request, read from a real repository and a fake `gh` on PATH.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import {
  parsePullRequestView,
  parseShortstat,
  resolveBranchChanges,
  resolveWorkspaceGitStatus,
  summarizeChecks,
} from "../src/tui-workspace-git.ts";

const run = promisify(execFile);
let root: string;
let repo: string;
let previousPath: string | undefined;
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (cwd: string, ...args: string[]) => run("git", args, { cwd, env });

before(async () => {
  root = await mkdtemp(join(tmpdir(), "orvlet-row-1857-"));
  const bare = join(root, "remote.git");
  await git(root, "init", "-q", "--bare", "-b", "main", bare);
  repo = join(root, "repo");
  await git(root, "clone", "-q", bare, repo);
  await writeFile(join(repo, "a.txt"), "one\ntwo\nthree\n");
  await git(repo, "add", "a.txt");
  await git(repo, "commit", "-q", "-m", "Initial");
  await git(repo, "push", "-q", "-u", "origin", "HEAD:main");
  await git(repo, "remote", "set-head", "origin", "main");
  previousPath = process.env.PATH;
});

after(async () => {
  process.env.PATH = previousPath;
  await rm(root, { recursive: true, force: true });
});

test("shortstat, checks and pull request JSON are parsed", () => {
  assert.deepEqual(parseShortstat(" 3 files changed, 42 insertions(+), 7 deletions(-)"), { files: 3, added: 42, removed: 7 });
  assert.deepEqual(parseShortstat(" 1 file changed, 2 insertions(+)"), { files: 1, added: 2, removed: 0 });
  assert.deepEqual(parseShortstat(" 1 file changed, 5 deletions(-)"), { files: 1, added: 0, removed: 5 });
  assert.deepEqual(parseShortstat(""), { files: 0, added: 0, removed: 0 });
  assert.equal(summarizeChecks([]), undefined);
  assert.equal(summarizeChecks([{ status: "COMPLETED", conclusion: "SUCCESS" }, { status: "COMPLETED", conclusion: "SKIPPED" }]), "passing");
  assert.equal(summarizeChecks([{ status: "COMPLETED", conclusion: "SUCCESS" }, { status: "IN_PROGRESS" }]), "pending");
  assert.equal(summarizeChecks([{ status: "IN_PROGRESS" }, { status: "COMPLETED", conclusion: "FAILURE" }]), "failing");
  assert.equal(summarizeChecks([{ state: "ERROR" }]), "failing");
  assert.equal(summarizeChecks([{ state: "PENDING" }]), "pending");
  assert.deepEqual(parsePullRequestView(JSON.stringify({ number: 12, state: "OPEN", isDraft: false, reviewDecision: "APPROVED", statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] })), { number: 12, state: "open", checks: "passing", review: "approved" });
  assert.deepEqual(parsePullRequestView(JSON.stringify({ number: 3, state: "OPEN", isDraft: true, reviewDecision: "", statusCheckRollup: [] })), { number: 3, state: "draft" });
  assert.deepEqual(parsePullRequestView(JSON.stringify({ number: 4, state: "MERGED" })), { number: 4, state: "merged" });
  assert.deepEqual(parsePullRequestView(JSON.stringify({ number: 5, state: "CLOSED", reviewDecision: "CHANGES_REQUESTED" })), { number: 5, state: "closed", review: "changes-requested" });
  for (const bad of ["", "not json", "[]", JSON.stringify({ number: 0, state: "OPEN" }), JSON.stringify({ number: 1, state: "WEIRD" })]) {
    assert.equal(parsePullRequestView(bad), undefined, bad);
  }
});

test("changes are measured against the branch's base: commits and uncommitted edits together, and a clean checkout is zero", async () => {
  // On the base branch: nothing yet.
  assert.deepEqual(await resolveBranchChanges(repo), { files: 0, added: 0, removed: 0 });
  await git(repo, "checkout", "-q", "-b", "fix/login");
  await writeFile(join(repo, "b.txt"), "x\ny\n");
  await git(repo, "add", "b.txt");
  await git(repo, "commit", "-q", "-m", "Add b");
  assert.deepEqual(await resolveBranchChanges(repo), { files: 1, added: 2, removed: 0 });
  // An uncommitted edit of a tracked file is counted too; an untracked file is not.
  await writeFile(join(repo, "a.txt"), "one\nTWO\nthree\nfour\n");
  await writeFile(join(repo, "untracked.txt"), "not counted\n");
  assert.deepEqual(await resolveBranchChanges(repo), { files: 2, added: 4, removed: 1 });
  // Back on main with only an uncommitted edit.
  await git(repo, "stash", "-q");
  await git(repo, "checkout", "-q", "main");
  await writeFile(join(repo, "a.txt"), "one\ntwo\nthree\nfive\n");
  assert.deepEqual(await resolveBranchChanges(repo), { files: 1, added: 1, removed: 0 });
  await git(repo, "checkout", "-q", "--", "a.txt");
  await git(repo, "checkout", "-q", "fix/login");
  await git(repo, "stash", "drop", "-q");
});

test("a repository without a base branch or a folder that is not a repository reports what it can", async () => {
  const plain = join(root, "plain");
  await mkdir(plain);
  assert.deepEqual(await resolveWorkspaceGitStatus({ workspaceDirectory: plain, pullRequest: true }), {});
  const lone = join(root, "lone");
  await git(root, "init", "-q", "-b", "topic", lone);
  await writeFile(join(lone, "f.txt"), "f\n");
  await git(lone, "add", "f.txt");
  await git(lone, "commit", "-q", "-m", "First");
  const status = await resolveWorkspaceGitStatus({ workspaceDirectory: lone, pullRequest: false });
  assert.equal(status.branch, "topic");
  assert.deepEqual(status.changes, { files: 0, added: 0, removed: 0 });
  assert.equal(status.pullRequest, undefined);
});

test("the pull request comes from the user's gh with one attempt; no pull request, a failure or pullRequest:false leave it out", async () => {
  const bin = join(root, "bin");
  await mkdir(bin);
  const log = join(root, "gh-calls.log");
  const script = (body: string) => writeFile(join(bin, "gh"), `#!/bin/sh\necho "$*" >> "${log}"\n${body}\n`);
  await chmod(bin, 0o755);
  process.env.PATH = `${bin}:${previousPath}`;

  await script(`echo '{"number":12,"state":"OPEN","isDraft":false,"reviewDecision":"REVIEW_REQUIRED","statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS"},{"status":"IN_PROGRESS"}]}'`);
  await chmod(join(bin, "gh"), 0o755);
  const withPr = await resolveWorkspaceGitStatus({ workspaceDirectory: repo, pullRequest: true });
  assert.equal(withPr.branch, "fix/login");
  assert.deepEqual(withPr.pullRequest, { number: 12, state: "open", checks: "pending", review: "review-required" });
  assert.deepEqual(withPr.changes, { files: 1, added: 2, removed: 0 });

  const { readFile } = await import("node:fs/promises");
  assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 1, "one gh call, no retry");
  assert.match(await readFile(log, "utf8"), /^pr view --json number,state,isDraft,reviewDecision,statusCheckRollup/u);

  assert.equal((await resolveWorkspaceGitStatus({ workspaceDirectory: repo, pullRequest: false })).pullRequest, undefined);
  assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 1, "pullRequest:false never runs gh");

  await script(`echo 'no pull requests found for branch "fix/login"' >&2; exit 1`);
  assert.equal((await resolveWorkspaceGitStatus({ workspaceDirectory: repo, pullRequest: true })).pullRequest, undefined);
  await script(`echo 'garbage'`);
  assert.equal((await resolveWorkspaceGitStatus({ workspaceDirectory: repo, pullRequest: true })).pullRequest, undefined);

  // gh not installed at all.
  process.env.PATH = join(root, "empty");
  assert.equal((await resolveWorkspaceGitStatus({ workspaceDirectory: repo, pullRequest: true })).pullRequest, undefined);
  process.env.PATH = previousPath;
});

test("the TUI command hands the status line its Git loader, scoped to the workspace", async () => {
  const { PassThrough } = await import("node:stream");
  const { runTuiCommand } = await import("../src/tui-command.ts");
  const home = await mkdtemp(join(tmpdir(), "orvlet-row-1857-wire-"));
  const calls: Array<{ workspaceDirectory: string; pullRequest: boolean }> = [];
  try {
    const stream = new PassThrough() as unknown as NodeJS.WriteStream;
    const code = await runTuiCommand(
      { stdout: stream, stderr: new PassThrough() as never, stdin: new PassThrough() as never } as never,
      { noColor: true } as never,
      {
        cwd: () => home,
        env: { HOME: home },
        skipUserConfig: true,
        resolveWorkspaceGitStatus: async (request: { workspaceDirectory: string; pullRequest: boolean }) => {
          calls.push({ workspaceDirectory: request.workspaceDirectory, pullRequest: request.pullRequest });
          return { branch: "fix/login", changes: { files: 1, added: 2, removed: 3 } };
        },
        runTui: async (options: { loadGitStatus?: (request: { pullRequest: boolean }, signal: AbortSignal) => Promise<unknown> }) => {
          assert.equal(typeof options.loadGitStatus, "function");
          const status = await options.loadGitStatus?.({ pullRequest: true }, new AbortController().signal);
          assert.deepEqual(status, { branch: "fix/login", changes: { files: 1, added: 2, removed: 3 } });
          return 0;
        },
      } as never,
      "git-status-wire",
    );
    assert.equal(code, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.pullRequest, true);
    assert.ok(calls[0]?.workspaceDirectory.endsWith(home.split("/").pop()!), calls[0]?.workspaceDirectory);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
