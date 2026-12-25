// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/resume-picker-repository.row2419.test.ts
// specs/tui.md, "Resume picker" (row 2419): /resume --repo lists the sessions of every folder of the
// current Git repository (the main checkout and its linked worktrees), and --all/--repo group sessions
// by repository so the worktrees of one repository form a single group. Real Git, real worktrees.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { buildSessionSelection, parseResumePickerArgs } from "../src/command-center/selections.ts";
import { listSessionsForTui } from "../src/tui-command-data.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });

async function layout() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-resume-repo-")));
  roots.push(root);
  const main = join(root, "app");
  const other = join(root, "site");
  const plain = join(root, "notes");
  await mkdir(main);
  await mkdir(other);
  await mkdir(plain);
  for (const folder of [main, other]) {
    git(folder, "init", "-q", "-b", "main");
    git(folder, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "init");
  }
  const linked = join(root, "app-feature");
  git(main, "worktree", "add", "-q", "-b", "feature", linked);
  return { root, main, other, plain, linked };
}

const session = (id: string, directory: string, updatedAt: number) => ({
  id,
  title: id,
  directory,
  time: { created: updatedAt - 1, updated: updatedAt },
});

function deps(cwd: string, sessions: ReturnType<typeof session>[]) {
  const seen: unknown[] = [];
  return {
    seen,
    value: {
      cwd: () => cwd,
      env: {},
      listSessions: async (options: { directory?: string }) => {
        seen.push(options);
        return sessions.filter((entry) => !options.directory || entry.directory === options.directory);
      },
      listSessionPullRequestLinks: async () => new Map(),
    } as never,
  };
}

test("--repo is a picker flag and combines with --sort", () => {
  assert.deepEqual(parseResumePickerArgs("--repo"), { all: false, repo: true, sort: "updated" });
  assert.deepEqual(parseResumePickerArgs("--repo --sort created"), { all: false, repo: true, sort: "created" });
  assert.equal(parseResumePickerArgs("--repo sess_1"), undefined, "a session id still resumes directly");
});

test("--repo lists the main checkout and its linked worktrees, not other repositories or plain folders", async () => {
  const { main, other, plain, linked } = await layout();
  const all = [session("in-main", main, 400), session("in-linked", linked, 500), session("in-other", other, 600), session("in-plain", plain, 700)];
  const { value, seen } = deps(linked, all);
  const listed = await listSessionsForTui(value, { repo: true });
  assert.deepEqual(listed.map((entry) => entry.id).sort(), ["in-linked", "in-main"]);
  assert.deepEqual(seen, [{ env: {}, limit: 500 }], "every folder is read, then filtered by repository");
  assert.ok(listed.every((entry) => entry.repository?.name === "app"), JSON.stringify(listed.map((entry) => entry.repository)));
  assert.equal(listed[0]!.repository!.key, listed[1]!.repository!.key, "one repository key for the checkout and its worktree");

  const fromMain = await listSessionsForTui(deps(main, all).value, { repo: true });
  assert.deepEqual(fromMain.map((entry) => entry.id).sort(), ["in-linked", "in-main"], "the same list from the main checkout");
});

test("outside a repository --repo falls back to the current folder only", async () => {
  const { main, plain } = await layout();
  const all = [session("in-main", main, 400), session("in-plain", plain, 700)];
  const listed = await listSessionsForTui(deps(plain, all).value, { repo: true });
  assert.deepEqual(listed.map((entry) => entry.id), ["in-plain"]);
  assert.equal(listed[0]!.repository, undefined);
});

test("--all and --repo group the picker by repository: worktrees together, newest group first", async () => {
  const { main, other, plain, linked } = await layout();
  const all = [
    session("main-old", main, 100),
    session("other-1", other, 300),
    session("linked-new", linked, 500),
    session("plain-1", plain, 400),
    session("main-mid", main, 200),
  ];
  const listed = await listSessionsForTui(deps(main, all).value, { all: true });
  const selection = buildSessionSelection(listed, { all: true, sort: "updated" });
  assert.deepEqual(
    selection.items.map((item) => item.id),
    ["linked-new", "main-mid", "main-old", "plain-1", "other-1"],
    "app (main + worktree) first because it holds the newest session, then notes, then site",
  );
  const linkedItem = selection.items.find((item) => item.id === "linked-new")!;
  assert.match(linkedItem.secondary ?? "", /\| app \|/u, "the repository name is shown");
  assert.ok(linkedItem.keywords?.includes("app"), "and can be typed into the filter");
  const plainItem = selection.items.find((item) => item.id === "plain-1")!;
  assert.doesNotMatch(plainItem.secondary ?? "", /\| notes \|/u, "a folder outside a repository has no repository label");
});
