// Automatic worktree cleanup policy (row 3053, specs/worktrees.md "Automatic worktree cleanup") against
// real temporary repositories. Nothing uses the network: the merged pull request is a scripted port.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { AutomaticWorktreeCleanupSettings, GitWorktreeCreateRequest, WorktreeCleanupPolicy, WorktreeCleanupRunReport } from "@orvlet/shared";
import { createGitWorktreeService } from "../src/git/worktreeService.js";
import { createWorktreeAutoCleanup, createWorktreeCleanupReportStore, type WorktreeAutoCleanupDeps } from "../src/git/worktreeAutoCleanup.js";

const execFileAsync = promisify(execFile);
const DAY_MS = 24 * 60 * 60 * 1000;
const git = async (cwd: string, ...args: string[]) =>
  (await execFileAsync("git", args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_TERMINAL_PROMPT: "0" } })).stdout;
const exists = (path: string) => stat(path).then(() => true, () => false);

async function setup() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-auto-cleanup-")));
  const repo = join(base, "repo");
  await mkdir(repo, { recursive: true });
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "config", "commit.gpgsign", "false");
  await writeFile(join(repo, "file.txt"), "one\n");
  await writeFile(join(repo, ".gitignore"), "build/\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "initial");
  let clock = new Date("2026-02-01T00:00:00Z");
  const service = createGitWorktreeService({ managedRoot: () => join(base, "data", "worktrees"), preferences: async () => ({}), now: () => clock });
  return { base, repo, service, advance: (days: number) => (clock = new Date(clock.getTime() + days * DAY_MS)), now: () => clock, cleanup: () => rm(base, { recursive: true, force: true }) };
}
const make = (ctx: Awaited<ReturnType<typeof setup>>, id: string) => ctx.service.create({ workspacePath: ctx.repo, title: id, taskId: id });
const commit = async (path: string, file: string) => {
  await writeFile(join(path, file), `${file}\n`);
  await git(path, "add", file);
  await git(path, "commit", "-q", "-m", `add ${file}`);
};

// What `/worktree` sends from a task in `source` (continueInWorktree.ts): the source is both workspace and origin.
const continueIn = (ctx: Awaited<ReturnType<typeof setup>>, source: string, id: string, extra: Partial<GitWorktreeCreateRequest> = {}) =>
  ctx.service.create({ workspacePath: source, title: id, taskId: id, createdBy: "user", continuedFrom: { sessionId: `session-${id}`, title: id, workspacePath: source }, ...extra });
const projectOf = (report: WorktreeCleanupRunReport, key: string) => report.projects.find((project) => project.project === key);
const removedFrom = (report: WorktreeCleanupRunReport, key: string) => projectOf(report, key)?.removed.map((entry) => entry.path);
const allRows = (report: WorktreeCleanupRunReport, key: string) => {
  const project = projectOf(report, key);
  return [...(project?.removed ?? []), ...(project?.kept ?? []), ...(project?.failed ?? [])].map((entry) => entry.path);
};
const keptAsShared = (report: WorktreeCleanupRunReport, key: string, path: string) =>
  projectOf(report, key)?.kept.some((entry) => entry.path === path && /continues from/u.test(entry.reason)) === true;

function runner(
  ctx: Awaited<ReturnType<typeof setup>>,
  settings: AutomaticWorktreeCleanupSettings | undefined,
  extra: {
    live?: string[];
    liveLookup?: (paths: readonly string[]) => Promise<readonly string[]>;
    settled?: string[];
    merged?: Record<string, { number: number; base: string }>;
    probe?: (project: { workspacePath: string; workspaceIdentity?: string }, branch: string) => Promise<void> | void;
    worktrees?: WorktreeAutoCleanupDeps["worktrees"];
  } = {},
) {
  return createWorktreeAutoCleanup({
    worktrees: extra.worktrees ?? ctx.service,
    settings: async () => settings,
    liveWorktreePaths: extra.liveLookup ?? (async (paths) => paths.filter((path) => extra.live?.includes(path))),
    tasksSettled: async (path) => extra.settled?.includes(path) ?? false,
    mergedPullRequest: async (project, branch) => {
      await extra.probe?.(project, branch);
      return extra.merged?.[branch] ?? null;
    },
    store: createWorktreeCleanupReportStore(() => join(ctx.base, "data")),
    now: ctx.now,
  });
}
const policy = (patch: Partial<WorktreeCleanupPolicy> = {}): WorktreeCleanupPolicy => ({ criteria: ["no-new-commits"], inactiveDays: 14, protectLocalFiles: "all", ...patch });

test("a task that becomes live during a pull request lookup is kept before removal", async () => {
  const ctx = await setup();
  try {
    const target = await make(ctx, "became-live");
    const live: string[] = [];
    const report = await runner(ctx, { enabled: true, policy: policy({ criteria: ["no-new-commits", "merged-pull-request"] }) }, {
      live,
      probe: () => { live.push(target.worktreePath); },
    }).run({ trigger: "manual" });
    assert.equal(await exists(target.worktreePath), true, "a newly live task protects its worktree");
    assert.deepEqual(report.projects.flatMap((project) => project.removed), []);
    assert.ok(projectOf(report, ctx.repo)?.kept.some((entry) => entry.path === target.worktreePath && /live task/u.test(entry.reason)));
  } finally {
    await ctx.cleanup();
  }
});

test("a failed live-owner refresh keeps the worktree rather than admitting removal", async () => {
  const ctx = await setup();
  try {
    const target = await make(ctx, "owner-unavailable");
    let lookups = 0;
    const report = await runner(ctx, { enabled: true, policy: policy() }, {
      liveLookup: async () => { if (++lookups > 1) throw new Error("owner unavailable"); return []; },
    }).run({ trigger: "manual" });
    assert.equal(await exists(target.worktreePath), true);
    assert.ok(projectOf(report, ctx.repo)?.kept.some((entry) => entry.path === target.worktreePath && /ownership.*checked/u.test(entry.reason)));
    assert.deepEqual(report.projects.flatMap((project) => project.removed), []);
  } finally {
    await ctx.cleanup();
  }
});

test("unattributed managed listings retain their keep reason without becoming deletion candidates", async () => {
  const ctx = await setup();
  try {
    await make(ctx, "managed");
    const missing = await make(ctx, "missing");
    const unmanaged = missing.worktreePath;
    await rm(unmanaged, { recursive: true });
    const report = await runner(ctx, { enabled: true, policy: policy() }).run({ trigger: "manual", dryRun: true });
    assert.ok(report.projects.flatMap((project) => project.kept).some((entry) => entry.path === unmanaged && entry.reason.length > 0), "the explicit keep reason is not discarded with unavailable metadata");
    assert.ok(report.projects.every((project) => !project.removed.some((entry) => entry.path === unmanaged)));
    assert.equal(await exists(unmanaged), false, "reporting does not recreate a missing folder");
  } finally {
    await ctx.cleanup();
  }
});

test("a workflow-only project still reports its protected worktree without a forge lookup", async () => {
  const ctx = await setup();
  try {
    const target = await ctx.service.create({ workspacePath: ctx.repo, title: "workflow-only", taskId: "workflow-only", createdBy: "workflow" });
    let probes = 0;
    const report = await runner(ctx, { enabled: true, policy: policy({ criteria: ["no-new-commits", "merged-pull-request"] }) }, {
      probe: () => { probes += 1; },
    }).run({ trigger: "manual" });
    assert.equal(await exists(target.worktreePath), true);
    assert.equal(probes, 0);
    assert.deepEqual(report.projects.flatMap((project) => project.removed), []);
    assert.ok(projectOf(report, ctx.repo)?.kept.some((entry) => entry.path === target.worktreePath && /only to task worktrees/u.test(entry.reason)));
  } finally {
    await ctx.cleanup();
  }
});

test("live-owner refresh uses the persisted workspace spelling when Git lists its real path", async () => {
  const ctx = await setup();
  try {
    const target = await make(ctx, "alias-live");
    const alias = join(ctx.base, "workspace-alias");
    await symlink(target.worktreePath, alias, "dir");
    const metadataFile = join(dirname(target.worktreePath), ".meta", `${target.metadata.taskId}.json`);
    const metadata = JSON.parse(await readFile(metadataFile, "utf8"));
    await writeFile(metadataFile, JSON.stringify({ ...metadata, worktreePath: alias }));
    let active = false;
    const lookups: string[][] = [];
    const report = await runner(ctx, { enabled: true, policy: policy({ criteria: ["no-new-commits", "merged-pull-request"] }) }, {
      probe: () => { active = true; },
      liveLookup: async (paths) => {
        lookups.push([...paths]);
        return active && paths.includes(alias) ? [alias] : [];
      },
    }).run({ trigger: "manual" });
    assert.ok(lookups.length > 1);
    assert.equal(await exists(target.worktreePath), true, "the live owner is addressed with its stored alias");
    assert.ok(projectOf(report, ctx.repo)?.kept.some((entry) => entry.path === target.worktreePath && /live task/u.test(entry.reason)));
    assert.deepEqual(report.projects.flatMap((project) => project.removed), []);
  } finally {
    await ctx.cleanup();
  }
});

test("an unattributed candidate is reported as kept without forge lookup or deletion", async () => {
  const ctx = await setup();
  try {
    await make(ctx, "known");
    const target = await make(ctx, "owner-race");
    const probes: string[] = [];
    const report = await runner(ctx, { enabled: true, policy: policy({ criteria: ["no-new-commits", "merged-pull-request"] }) }, {
      worktrees: { ...ctx.service, listManagedWorktrees: async () => (await ctx.service.listManagedWorktrees()).filter((entry) => entry.taskId !== target.metadata.taskId) },
      probe: (_project, branch) => { probes.push(branch); },
    }).run({ trigger: "manual" });
    assert.equal(await exists(target.worktreePath), true);
    assert.ok(!probes.includes(target.branch));
    assert.ok(report.projects.flatMap((project) => project.kept).some((entry) => entry.path === target.worktreePath && /metadata.*established/u.test(entry.reason)));
    assert.ok(report.projects.every((project) => !project.removed.some((entry) => entry.path === target.worktreePath)));
  } finally {
    await ctx.cleanup();
  }
});

test("removes only safe worktrees that meet a criterion, reports every removal and keep reason, and keeps the branches", async () => {
  const ctx = await setup();
  try {
    const empty = await make(ctx, "empty");
    const merged = await make(ctx, "merged");
    await commit(merged.worktreePath, "merged.txt");
    await git(ctx.repo, "merge", "-q", "--no-ff", "--no-edit", merged.branch);
    const unmerged = await make(ctx, "unmerged");
    await commit(unmerged.worktreePath, "unmerged.txt");
    const dirty = await make(ctx, "dirty");
    await writeFile(join(dirty.worktreePath, "file.txt"), "changed\n");
    const live = await make(ctx, "live");
    const run = runner(ctx, { enabled: true, policy: policy() }, { live: [live.worktreePath] });
    const report = await run.run({ trigger: "manual" });
    const project = report.projects[0]!;
    assert.deepEqual(project.removed.map((r) => r.path).sort(), [empty.worktreePath, merged.worktreePath].sort());
    assert.ok(project.removed.every((r) => r.criteria.includes("no-new-commits") && typeof r.safeBecause === "string" && r.safeBecause.length > 0));
    for (const kept of [unmerged, dirty, live]) assert.equal(await exists(kept.worktreePath), true, "unsafe or live worktrees stay");
    for (const gone of [empty, merged]) {
      assert.equal(await exists(gone.worktreePath), false);
      assert.match(await git(ctx.repo, "branch", "--list", gone.branch), new RegExp(gone.branch.replace(/[/]/gu, "\\/")), "the branch is kept");
    }
    const reasons = Object.fromEntries(project.kept.map((k) => [k.path, k.reason]));
    assert.match(reasons[unmerged.worktreePath]!, /not on any other branch/u);
    assert.match(reasons[dirty.worktreePath]!, /uncommitted/u);
    assert.match(reasons[live.worktreePath]!, /live task/u);
    assert.equal((await run.reports())[0]?.at, report.at, "the run is stored");
  } finally {
    await ctx.cleanup();
  }
});

test("a safe worktree that meets no enabled criterion is kept with the reason; inactive and settled criteria remove it", async () => {
  const ctx = await setup();
  try {
    const recent = await make(ctx, "recent");
    await commit(recent.worktreePath, "recent.txt");
    await git(ctx.repo, "merge", "-q", "--no-ff", "--no-edit", recent.branch);
    const none = await runner(ctx, { enabled: true, policy: policy({ criteria: ["inactive"] }) }).run({ trigger: "manual" });
    assert.equal(none.projects[0]!.removed.length, 0);
    assert.match(none.projects[0]!.kept[0]!.reason, /meets none of: inactive/u);
    ctx.advance(15);
    const dry = await runner(ctx, { enabled: true, policy: policy({ criteria: ["inactive"] }) }).run({ trigger: "manual", dryRun: true });
    assert.deepEqual(dry.projects[0]!.removed.map((r) => r.criteria), [["inactive"]]);
    assert.equal(await exists(recent.worktreePath), true, "a dry run removes nothing");
    const settled = await runner(ctx, { enabled: true, policy: policy({ criteria: ["settled"] }) }, { settled: [recent.worktreePath] }).run({ trigger: "manual" });
    assert.deepEqual(settled.projects[0]!.removed.map((r) => r.criteria), [["settled"]]);
    assert.equal(await exists(recent.worktreePath), false);
  } finally {
    await ctx.cleanup();
  }
});

test("a squash-merged branch counts only through a merged pull request into the default branch at its exact head", async () => {
  const ctx = await setup();
  try {
    const squashed = await make(ctx, "squashed");
    await commit(squashed.worktreePath, "squashed.txt");
    const other = await make(ctx, "other");
    await commit(other.worktreePath, "other.txt");
    const settings = { enabled: true, policy: policy({ criteria: ["merged-pull-request"] }) };
    // No merged pull request: both keep their unmerged commits.
    const without = await runner(ctx, settings).run({ trigger: "manual" });
    assert.equal(without.projects[0]!.removed.length, 0);
    // A pull request merged into the default branch proves the first; one merged into another base proves nothing.
    const proven = await runner(ctx, settings, { merged: { [squashed.branch]: { number: 7, base: "main" } } }).run({ trigger: "manual" });
    assert.deepEqual(proven.projects[0]!.removed.map((r) => r.path), [squashed.worktreePath]);
    assert.match(proven.projects[0]!.removed[0]!.safeBecause, /pull request #7 merged into main/u);
    assert.equal(await exists(other.worktreePath), true);
    // The head moved after the proof: the removal re-check keeps it.
    const moved = await make(ctx, "moved");
    await commit(moved.worktreePath, "moved.txt");
    const head = (await git(moved.worktreePath, "rev-parse", "HEAD")).trim();
    const stale = createWorktreeAutoCleanup({
      worktrees: ctx.service,
      settings: async () => settings,
      liveWorktreePaths: async () => [],
      tasksSettled: async () => false,
      mergedPullRequest: async (_p, branch) => {
        if (branch === moved.branch) await commit(moved.worktreePath, "later.txt");
        return branch === moved.branch ? { number: 9, base: "main" } : null;
      },
      store: createWorktreeCleanupReportStore(() => join(ctx.base, "data")),
      now: ctx.now,
    });
    const report = await stale.run({ trigger: "manual" });
    assert.equal(await exists(moved.worktreePath), true, `head ${head} moved after the pull request was proven`);
    assert.equal(report.projects[0]!.removed.some((r) => r.path === moved.worktreePath), false);
  } finally {
    await ctx.cleanup();
  }
});

test("the local-files class decides whether ignored or untracked files protect a worktree", async () => {
  const ctx = await setup();
  try {
    const ignored = await make(ctx, "ignored");
    await mkdir(join(ignored.worktreePath, "build"));
    await writeFile(join(ignored.worktreePath, "build", "out.bin"), "x");
    const untracked = await make(ctx, "untracked");
    await writeFile(join(untracked.worktreePath, "notes.txt"), "mine\n");
    const all = await runner(ctx, { enabled: true, policy: policy({ protectLocalFiles: "all" }) }).run({ trigger: "manual", dryRun: true });
    assert.equal(all.projects[0]!.removed.length, 0);
    const untrackedOnly = await runner(ctx, { enabled: true, policy: policy({ protectLocalFiles: "untracked" }) }).run({ trigger: "manual" });
    assert.deepEqual(untrackedOnly.projects[0]!.removed.map((r) => r.path), [ignored.worktreePath], JSON.stringify(untrackedOnly.projects[0]));
    assert.equal(await exists(untracked.worktreePath), true, "an untracked file still protects it");
    const none = await runner(ctx, { enabled: true, policy: policy({ protectLocalFiles: "none" }) }).run({ trigger: "manual" });
    assert.deepEqual(none.projects[0]!.removed.map((r) => r.path), [untracked.worktreePath]);
  } finally {
    await ctx.cleanup();
  }
});

test("a project inherits, turns the policy off or has its own; the policy is off unless enabled; shared worktrees stay", async () => {
  const ctx = await setup();
  try {
    const empty = await make(ctx, "empty");
    const off = await runner(ctx, undefined).run({ trigger: "startup" });
    assert.equal(off.projects.length, 0);
    assert.equal(await exists(empty.worktreePath), true, "nothing runs without the setting");
    const disabled = await runner(ctx, { enabled: false, policy: policy() }).run({ trigger: "startup" });
    assert.equal(disabled.projects.length, 0);
    const key = ctx.repo;
    const projectOff = await runner(ctx, { enabled: true, policy: policy(), projects: { [key]: { mode: "off" } } }).run({ trigger: "hourly" });
    assert.deepEqual(projectOff.skippedProjects, [key]);
    assert.equal(await exists(empty.worktreePath), true);
    const custom = await runner(ctx, { enabled: true, policy: policy({ criteria: ["inactive"] }), projects: { [key]: { mode: "custom", policy: policy({ criteria: ["no-new-commits"] }) } } }).run({ trigger: "change", dryRun: true });
    assert.equal(custom.projects[0]!.mode, "custom");
    assert.equal(custom.projects[0]!.removed.length, 1);
    const customOff = await runner(ctx, { enabled: false, policy: policy(), projects: { [key]: { mode: "custom", policy: policy() } } }).run({ trigger: "change", dryRun: true });
    assert.equal(customOff.projects[0]!.removed.length, 1, "a custom policy applies even when the global one is off");
    // A worktree another one continues from is shared and stays.
    const child = await ctx.service.create({ workspacePath: ctx.repo, title: "child", taskId: "child", continuedFrom: { sessionId: "s", title: "t", workspacePath: empty.worktreePath } } as never);
    void child;
    const shared = await runner(ctx, { enabled: true, policy: policy() }).run({ trigger: "manual", dryRun: true });
    assert.equal(shared.projects[0]!.removed.some((r) => r.path === empty.worktreePath), false);
    assert.ok(shared.projects[0]!.kept.some((k) => k.path === empty.worktreePath && /continues from/u.test(k.reason)));
  } finally {
    await ctx.cleanup();
  }
});

test("a /worktree child made inside a managed worktree keeps its source until a run after the child is gone", async () => {
  const ctx = await setup();
  try {
    const source = await make(ctx, "source");
    const settings = { enabled: true, policy: policy() };
    const before = await runner(ctx, settings).run({ trigger: "manual", dryRun: true });
    assert.deepEqual(removedFrom(before, ctx.repo), [source.worktreePath], "nothing continues from it yet");
    const child = await continueIn(ctx, source.worktreePath, "child");
    assert.equal(child.metadata.parentProjectIdentity, source.worktreePath, "the child's project is the source, not the repository");
    const dry = await runner(ctx, settings).run({ trigger: "manual", dryRun: true });
    assert.deepEqual(removedFrom(dry, ctx.repo), [], JSON.stringify(dry));
    assert.equal(keptAsShared(dry, ctx.repo, source.worktreePath), true, JSON.stringify(dry));
    assert.deepEqual(removedFrom(dry, source.worktreePath), [child.worktreePath]);
    await runner(ctx, settings).run({ trigger: "manual" });
    assert.equal(await exists(child.worktreePath), false);
    assert.equal(await exists(source.worktreePath), true, "the claim held for the whole run that removed the child");
    await runner(ctx, settings).run({ trigger: "manual" });
    assert.equal(await exists(source.worktreePath), false, "a later run sees no claim");
    for (const branch of [source.branch, child.branch]) assert.notEqual((await git(ctx.repo, "branch", "--list", branch)).trim(), "", "the branch is kept");
  } finally {
    await ctx.cleanup();
  }
});

test("permanent and workflow worktrees are never candidates but still claim their source", async () => {
  const ctx = await setup();
  try {
    const forPermanent = await make(ctx, "for-permanent");
    const forWorkflow = await make(ctx, "for-workflow");
    const permanent = await continueIn(ctx, forPermanent.worktreePath, "permanent", { permanent: true });
    const workflow = await continueIn(ctx, forWorkflow.worktreePath, "workflow", { createdBy: "workflow" });
    assert.equal(permanent.metadata.permanent, true);
    assert.equal(workflow.metadata.createdBy, "workflow");
    const dry = await runner(ctx, { enabled: true, policy: policy() }).run({ trigger: "manual", dryRun: true });
    assert.deepEqual(removedFrom(dry, ctx.repo), [], JSON.stringify(dry));
    assert.equal(keptAsShared(dry, ctx.repo, forPermanent.worktreePath), true);
    assert.equal(keptAsShared(dry, ctx.repo, forWorkflow.worktreePath), true);
  } finally {
    await ctx.cleanup();
  }
});

test("a claim is compared by real path and covers the worktree that contains it", async () => {
  const ctx = await setup();
  try {
    const linked = await make(ctx, "linked");
    const nested = await make(ctx, "nested");
    const alias = join(ctx.base, "alias");
    await symlink(linked.worktreePath, alias);
    await mkdir(join(nested.worktreePath, "pkg"));
    await continueIn(ctx, alias, "through-link");
    await continueIn(ctx, join(nested.worktreePath, "pkg"), "from-subfolder");
    const dry = await runner(ctx, { enabled: true, policy: policy() }).run({ trigger: "manual", dryRun: true });
    assert.equal(keptAsShared(dry, ctx.repo, linked.worktreePath), true, JSON.stringify(dry));
    assert.equal(keptAsShared(dry, ctx.repo, nested.worktreePath), true, JSON.stringify(dry));
  } finally {
    await ctx.cleanup();
  }
});

test("a child created during the run stops the removal of its source", async () => {
  const ctx = await setup();
  try {
    const source = await make(ctx, "source");
    const settings = { enabled: true, policy: policy({ criteria: ["merged-pull-request"] }) };
    const report = await runner(ctx, settings, {
      merged: { [source.branch]: { number: 5, base: "main" } },
      probe: async () => {
        await continueIn(ctx, source.worktreePath, "late-child");
      },
    }).run({ trigger: "manual" });
    assert.equal(await exists(source.worktreePath), true, JSON.stringify(report));
    assert.equal(keptAsShared(report, ctx.repo, source.worktreePath), true, JSON.stringify(report));
  } finally {
    await ctx.cleanup();
  }
});

test("a project's policy, removals and report stop at the worktrees its metadata names", async () => {
  const ctx = await setup();
  try {
    const source = await make(ctx, "source");
    const sibling = await make(ctx, "sibling");
    const child = await continueIn(ctx, source.worktreePath, "child");
    // The repository is Off: the nested project's inherited policy must not reach the repository's worktrees.
    const rootOff = await runner(ctx, { enabled: true, policy: policy(), projects: { [ctx.repo]: { mode: "off" } } }).run({ trigger: "manual" });
    assert.deepEqual(rootOff.skippedProjects, [ctx.repo]);
    assert.equal(await exists(sibling.worktreePath), true, JSON.stringify(rootOff));
    assert.equal(await exists(source.worktreePath), true, JSON.stringify(rootOff));
    assert.equal(await exists(child.worktreePath), false);
    assert.deepEqual(allRows(rootOff, source.worktreePath), [child.worktreePath], "no row for another project's worktree");
    // The nested project is Off: the repository's policy must not reach its worktree either.
    const secondChild = await continueIn(ctx, source.worktreePath, "second-child");
    const nestedOff = await runner(ctx, { enabled: true, policy: policy(), projects: { [source.worktreePath]: { mode: "off" } } }).run({ trigger: "manual" });
    assert.deepEqual(nestedOff.skippedProjects, [source.worktreePath]);
    assert.equal(await exists(secondChild.worktreePath), true, JSON.stringify(nestedOff));
    assert.equal(allRows(nestedOff, ctx.repo).includes(secondChild.worktreePath), false);
    assert.deepEqual(removedFrom(nestedOff, ctx.repo), [sibling.worktreePath]);
  } finally {
    await ctx.cleanup();
  }
});

test("a workflow worktree in the project is reported as kept, never removed and never looked up", async () => {
  const ctx = await setup();
  try {
    const task = await make(ctx, "task");
    const workflow = await ctx.service.create({ workspacePath: ctx.repo, title: "workflow", taskId: "workflow", createdBy: "workflow" });
    const probed: string[] = [];
    const report = await runner(ctx, { enabled: true, policy: policy({ criteria: ["no-new-commits", "merged-pull-request"] }) }, { probe: (_project, branch) => void probed.push(branch) }).run({ trigger: "manual" });
    assert.equal(await exists(workflow.worktreePath), true, JSON.stringify(report));
    assert.equal(await exists(task.worktreePath), false);
    assert.ok(projectOf(report, ctx.repo)?.kept.some((entry) => entry.path === workflow.worktreePath && /only to task worktrees/u.test(entry.reason)), JSON.stringify(report));
    assert.deepEqual(probed, [task.branch]);
  } finally {
    await ctx.cleanup();
  }
});

test("the same path under another workspace identity is another project", async () => {
  const ctx = await setup();
  try {
    const identity = "ssh://example.invalid/repo";
    const local = await make(ctx, "local");
    const remote = await ctx.service.create({ workspacePath: ctx.repo, workspaceIdentity: identity, title: "remote", taskId: "remote" });
    const remoteNested = await ctx.service.create({ workspacePath: remote.worktreePath, workspaceIdentity: identity, title: "remote-nested", taskId: "remote-nested" });
    const remoteOff = await runner(ctx, { enabled: true, policy: policy(), projects: { [identity]: { mode: "off" } } }).run({ trigger: "manual", dryRun: true });
    assert.deepEqual(remoteOff.skippedProjects, [identity], "two parent folders of one identity are one skipped project");
    assert.deepEqual(removedFrom(remoteOff, ctx.repo), [local.worktreePath], JSON.stringify(remoteOff));
    const targets: Array<{ workspacePath: string; workspaceIdentity?: string }> = [];
    const localOff = await runner(ctx, { enabled: true, policy: policy({ criteria: ["no-new-commits", "merged-pull-request"] }), projects: { [ctx.repo]: { mode: "off" } } }, { probe: (project) => void targets.push(project) }).run({ trigger: "manual", dryRun: true });
    assert.deepEqual(localOff.skippedProjects, [ctx.repo]);
    assert.deepEqual(localOff.projects.flatMap((project) => project.removed.map((entry) => entry.path)).sort(), [remote.worktreePath, remoteNested.worktreePath].sort(), JSON.stringify(localOff));
    assert.ok(localOff.projects.every((project) => project.project === identity));
    assert.deepEqual(targets.map((target) => target.workspaceIdentity), [identity, identity], "the identity reaches the pull request lookup");
    assert.deepEqual(targets.map((target) => target.workspacePath).sort(), [ctx.repo, remote.worktreePath].sort());
    // A claim from another identity keeps the worktree and merges nothing: the child stays in its own project.
    const child = await ctx.service.create({ workspacePath: ctx.repo, title: "child", taskId: "child", continuedFrom: { sessionId: "s", title: "t", workspacePath: local.worktreePath, workspaceIdentity: "ssh://other.invalid/repo" } });
    const claimed = await runner(ctx, { enabled: true, policy: policy() }).run({ trigger: "manual", dryRun: true });
    assert.equal(keptAsShared(claimed, ctx.repo, local.worktreePath), true, JSON.stringify(claimed));
    assert.equal(child.metadata.parentProjectIdentity, ctx.repo);
    assert.ok(removedFrom(claimed, ctx.repo)?.includes(child.worktreePath));
  } finally {
    await ctx.cleanup();
  }
});

test("a project whose parent folder is gone reports failures while the other projects run and the report is stored", async () => {
  const ctx = await setup();
  try {
    const source = await make(ctx, "source");
    const child = await continueIn(ctx, source.worktreePath, "child");
    const other = await make(ctx, "other");
    await git(ctx.repo, "worktree", "remove", "--force", source.worktreePath);
    const run = runner(ctx, { enabled: true, policy: policy() });
    const report = await run.run({ trigger: "manual" });
    const failed = projectOf(report, source.worktreePath)?.failed ?? [];
    assert.deepEqual(failed.map((entry) => [entry.path, entry.branch]), [[child.worktreePath, child.branch]], JSON.stringify(report));
    assert.match(failed[0]!.message, /could not be checked/u);
    assert.equal(await exists(child.worktreePath), true, "nothing in that project is touched");
    assert.deepEqual(removedFrom(report, ctx.repo), [other.worktreePath]);
    assert.equal(await exists(other.worktreePath), false);
    assert.equal((await run.reports())[0]?.at, report.at, "the run is stored");
  } finally {
    await ctx.cleanup();
  }
});

test("a removal that throws is reported and the others still run", async () => {
  const ctx = await setup();
  try {
    const stuck = await make(ctx, "stuck");
    const free = await make(ctx, "free");
    const report = await runner(ctx, { enabled: true, policy: policy() }, {
      worktrees: {
        ...ctx.service,
        cleanup: async (request) => {
          if (request.worktreePaths.includes(stuck.worktreePath)) throw new Error("re-check failed");
          return await ctx.service.cleanup(request);
        },
      },
    }).run({ trigger: "manual" });
    assert.deepEqual(projectOf(report, ctx.repo)?.failed, [{ path: stuck.worktreePath, branch: stuck.branch, message: "re-check failed" }]);
    assert.deepEqual(removedFrom(report, ctx.repo), [free.worktreePath]);
    assert.equal(await exists(stuck.worktreePath), true);
    assert.equal(await exists(free.worktreePath), false);
  } finally {
    await ctx.cleanup();
  }
});
