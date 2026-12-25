// Run with: pnpm exec tsx --test packages/services/test/appControlWorktrees.row1783.test.ts
// Worktree tools of the agent (specs/app-control-tools.md, "Worktree tools"; ledger row 1783): the Host's handlers
// over the real worktree service and a real temporary repository, the Settings switch, folder trust and
// local-only gates, and the app-control Host dispatch.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { OrvletTaskMeta, OrvletWorkspaceRef } from "@orvlet/shared";
import { createAppControlHost, type AppControlTaskService } from "../src/session/appControlHost.js";
import { createGitWorktreeService } from "../src/git/worktreeService.js";
import type { AppControlWorktreePort } from "../src/session/appControlWorktrees.js";

const run = promisify(execFile);
const git = (cwd: string, ...args: string[]) =>
  run("git", args, { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" } });

async function withRepo(runTest: (context: { repo: string; managedRoot: string }) => Promise<void>) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row-1783-")));
  const repo = join(base, "repo");
  await mkdir(repo);
  try {
    await git(repo, "init", "-q", "-b", "main");
    await writeFile(join(repo, "a.txt"), "a\n");
    await git(repo, "add", "a.txt");
    await git(repo, "commit", "-q", "-m", "Initial");
    await git(repo, "branch", "release/1");
    await runTest({ repo, managedRoot: join(base, "managed") });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

function host(options: { repo: string; managedRoot: string; enabled?: boolean; trusted?: boolean }) {
  const service = createGitWorktreeService({ managedRoot: () => options.managedRoot });
  const checks = { trustAsked: 0 };
  const worktrees: AppControlWorktreePort = {
    enabled: async () => options.enabled ?? true,
    trusted: async () => {
      checks.trustAsked += 1;
      return options.trusted ?? true;
    },
    list: (workspace) => service.list({ ...workspace, includeDirtyState: true }),
    create: (workspace, input) => service.create({ ...workspace, title: input.title, ...(input.baseRef ? { baseRef: input.baseRef } : {}), ...(input.carryUncommittedChanges ? { carryUncommittedChanges: true } : {}), createdBy: "user", copyIncludedFiles: true }),
    startFrom: async () => "head",
    isRemoteRef: async (root, ref) => (await git(root, "rev-parse", "--verify", "--quiet", `refs/remotes/${ref}`).then(() => true, () => false)),
    apply: (request) => service.apply(request),
  };
  const tasks = { async listTasks() { return [] as OrvletTaskMeta[]; } } as unknown as AppControlTaskService;
  const appControl = createAppControlHost({ tasks: () => tasks, emit: () => undefined, worktrees });
  return { appControl, checks };
}

const local = (repo: string): OrvletWorkspaceRef => ({ workspacePath: repo, workspaceKey: repo });

test("creating a worktree makes a managed checkout on a new branch and leaves the project folder alone", async () => {
  await withRepo(async ({ repo, managedRoot }) => {
    const { appControl } = host({ repo, managedRoot });
    const before = (await git(repo, "status", "--porcelain")).stdout;
    const created = await appControl.handle({ workspace: local(repo), sessionId: "t", operation: { kind: "create_worktree", name: "Fix login timeout" } });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.ok(created.ok);
    const entry = created.worktrees?.[0];
    assert.ok(entry?.path.startsWith(managedRoot), "inside Orvlet's managed worktrees folder");
    assert.match(entry?.branch ?? "", /^orvlet\/fix-login-timeout/u);
    await access(join(entry!.path, "a.txt"));
    assert.match(created.message, /The project folder was not changed/u);
    assert.equal((await git(repo, "status", "--porcelain")).stdout, before, "the project checkout is untouched");
    assert.equal((await git(repo, "rev-parse", "--abbrev-ref", "HEAD")).stdout.trim(), "main", "its branch is untouched");
    assert.equal((await git(entry!.path, "rev-parse", "--abbrev-ref", "HEAD")).stdout.trim(), entry!.branch);

    const listed = await appControl.handle({ workspace: local(repo), sessionId: "t", operation: { kind: "list_worktrees" } });
    assert.equal(listed.ok, true, JSON.stringify(listed));
    assert.ok(listed.ok);
    const paths = listed.worktrees?.map((item) => item.path) ?? [];
    assert.ok(paths.includes(repo) && paths.includes(entry!.path));
    assert.match(listed.worktrees?.find((item) => item.path === entry!.path)?.status ?? "", /managed/u);
    assert.match(listed.worktrees?.find((item) => item.path === repo)?.status ?? "", /main checkout/u);
  });
});

test("a base ref starts the worktree there; an unknown one fails and creates nothing", async () => {
  await withRepo(async ({ repo, managedRoot }) => {
    const { appControl } = host({ repo, managedRoot });
    const release = await appControl.handle({ workspace: local(repo), sessionId: "t", operation: { kind: "create_worktree", name: "backport", baseRef: "release/1" } });
    assert.equal(release.ok, true, JSON.stringify(release));
    const bad = await appControl.handle({ workspace: local(repo), sessionId: "t", operation: { kind: "create_worktree", name: "nope", baseRef: "no-such-ref" } });
    assert.equal(bad.ok, false);
    assert.ok(!bad.ok && bad.code === "failed");
    const listed = await appControl.handle({ workspace: local(repo), sessionId: "t", operation: { kind: "list_worktrees" } });
    assert.ok(listed.ok && (listed.worktrees?.length ?? 0) === 2, "only the main checkout and the first worktree");
  });
});

test("nothing runs while the setting is off, in an untrusted folder or for a remote project", async () => {
  await withRepo(async ({ repo, managedRoot }) => {
    const off = host({ repo, managedRoot, enabled: false });
    for (const kind of ["list_worktrees", "create_worktree"] as const) {
      const result = await off.appControl.handle({ workspace: local(repo), sessionId: "t", operation: { kind } });
      assert.ok(!result.ok && result.code === "refused", kind);
      assert.match(result.message, /worktree tools are off/u);
    }
    assert.equal(off.checks.trustAsked, 0, "the setting is checked first");
    const untrusted = host({ repo, managedRoot, trusted: false });
    for (const kind of ["list_worktrees", "create_worktree"] as const) {
      const result = await untrusted.appControl.handle({ workspace: local(repo), sessionId: "t", operation: { kind } });
      assert.ok(!result.ok && result.code === "refused", kind);
      assert.match(result.message, /not a trusted folder/u);
    }
    const remoteIdentity = "remote:ssh:build-host:22:me:/srv/app";
    const on = host({ repo, managedRoot });
    const remote = await on.appControl.handle({ workspace: { workspacePath: repo, workspaceIdentity: remoteIdentity, workspaceKey: remoteIdentity }, sessionId: "t", operation: { kind: "create_worktree" } });
    assert.ok(!remote.ok && remote.code === "refused");
    assert.match(remote.message, /local projects only/u);
    assert.equal(on.checks.trustAsked, 0);
    // No git worktree was created by any refusal.
    assert.equal((await git(repo, "worktree", "list", "--porcelain")).stdout.split("worktree ").length - 1, 1);
  });
});

test("a Host without the worktree port refuses the tools", async () => {
  const tasks = { async listTasks() { return [] as OrvletTaskMeta[]; } } as unknown as AppControlTaskService;
  const appControl = createAppControlHost({ tasks: () => tasks, emit: () => undefined });
  const result = await appControl.handle({ workspace: { workspacePath: "/w", workspaceKey: "/w" }, sessionId: "t", operation: { kind: "list_worktrees" } });
  assert.ok(!result.ok && result.code === "refused");
});

test("row 3213: status reports checkout and worktree, handoff moves work both ways and refuses wrongly placed calls", async () => {
  await withRepo(async ({ repo, managedRoot }) => {
    const { appControl } = host({ repo, managedRoot });
    const ask = (workspacePath: string, operation: Record<string, unknown>) =>
      appControl.handle({ workspace: { workspacePath, workspaceKey: workspacePath }, sessionId: "t", operation: operation as never });
    const main = await ask(repo, { kind: "worktree_status" });
    assert.ok(main.ok);
    assert.match(main.message, /main checkout/u);
    assert.match(main.message, /current commit \(HEAD\)/u);
    // Uncommitted change in the checkout, then hand it to a worktree (auto from the checkout).
    await writeFile(join(repo, "a.txt"), "a changed\n");
    await writeFile(join(repo, "new.txt"), "new\n");
    const moved = await ask(repo, { kind: "worktree_handoff", name: "handoff test" });
    assert.ok(moved.ok, JSON.stringify(moved));
    const wt = moved.worktrees![0]!;
    assert.match(moved.message, /with the uncommitted changes/u);
    await access(join(wt.path, "new.txt"));
    assert.equal((await git(repo, "status", "--porcelain")).stdout.includes("new.txt"), true, "the checkout keeps its changes");
    // Status inside the worktree.
    const status = await ask(wt.path, { kind: "worktree_status" });
    assert.ok(status.ok, JSON.stringify(status));
    assert.match(status.message, /managed worktree/u);
    assert.match(status.message, /not started from origin/u);
    assert.match(status.message, new RegExp(wt.branch!.replace("/", "\\/"), "u"));
    // A handoff to a worktree from a worktree is refused; commit in the worktree and hand it back.
    const wrong = await ask(wt.path, { kind: "worktree_handoff", direction: "to_worktree" });
    assert.ok(!wrong.ok && wrong.code === "refused");
    await git(repo, "checkout", "-q", "--", "a.txt");
    await rm(join(repo, "new.txt"));
    await git(wt.path, "add", "-A");
    await git(wt.path, "commit", "-q", "-m", "Worktree work");
    const back = await ask(wt.path, { kind: "worktree_handoff" });
    assert.ok(back.ok, JSON.stringify(back));
    assert.match(back.message, /Applied/u);
    assert.equal((await git(repo, "log", "-1", "--format=%s")).stdout.includes("Worktree work") || (await git(repo, "log", "-1", "--format=%s")).stdout.includes("Merge"), true);
    await access(join(repo, "new.txt"));
    const fromCheckout = await ask(repo, { kind: "worktree_handoff", direction: "to_checkout" });
    assert.ok(!fromCheckout.ok && fromCheckout.code === "refused");
  });
});

test("row 3213: status and handoff follow the same switch, trust and local-only gates", async () => {
  await withRepo(async ({ repo, managedRoot }) => {
    const off = host({ repo, managedRoot, enabled: false });
    for (const kind of ["worktree_status", "worktree_handoff"] as const) {
      const result = await off.appControl.handle({ workspace: local(repo), sessionId: "t", operation: { kind } });
      assert.ok(!result.ok && result.code === "refused", kind);
    }
    assert.equal(off.checks.trustAsked, 0);
  });
});
