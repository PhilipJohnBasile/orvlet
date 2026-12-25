// Row 3080 (specs/worktrees.md, "Workspace providers"): a project's workspace provider creates and removes an isolated
// folder through a declared command pair. Real temporary folders and real commands (`cp -R`, `rm -rf`); no shell.
import assert from "node:assert/strict";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { WorkspaceProviderDefinition } from "@orvlet/shared";
import { createWorkspaceProviderService } from "../src/git/workspaceProviderService.js";
import { commitFiles, git, initRepo, makeTempDir, useFixtureGitEnvironment } from "./fixtures/gitRepoFixture.js";

const exists = (path: string) => lstat(path).then(() => true, () => false);
const copyProvider: WorkspaceProviderDefinition = {
  id: "copy",
  name: "Copy clone",
  create: { program: "/bin/cp", args: ["-R", "{source}", "{path}"] },
  remove: { program: "/bin/rm", args: ["-rf", "{path}"] },
};

async function fixture(t: test.TestContext, providers: WorkspaceProviderDefinition[] = [copyProvider]) {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-workspace-provider-");
  t.after(async () => {
    restore();
    await temp.cleanup();
  });
  const trusted: string[] = [];
  const service = createWorkspaceProviderService({
    providers: async () => providers,
    root: () => join(temp.path, "data", "workspace-providers"),
    folderTrust: { inheritWorktreeTrust: async ({ worktreePath }) => (trusted.push(worktreePath), { inherited: true }) },
  });
  return { temp, service, trusted };
}

test("a non-Git folder gets an isolated workspace, is ready, and is removed with the same dirty rule", async (t) => {
  const { temp, service, trusted } = await fixture(t);
  const source = join(temp.path, "plain-project");
  await mkdir(source, { recursive: true });
  await writeFile(join(source, "notes.txt"), "original\n");
  const created = await service.create({ workspacePath: source, providerId: "copy", name: "Try it" });
  assert.equal(created.metadata.readiness.state, "ready");
  assert.equal(created.metadata.gitBacked, false);
  assert.equal(created.folderTrust?.status, "inherited");
  assert.deepEqual(trusted, [created.metadata.path]);
  assert.equal(await readFile(join(created.metadata.path, "notes.txt"), "utf8"), "original\n");
  assert.notEqual(created.metadata.path, source);

  const clean = (await service.list({ workspacePath: source }))[0];
  assert.equal(clean?.dirtyCount, 0);

  await writeFile(join(created.metadata.path, "new-file.txt"), "work\n");
  const dirty = (await service.list({ workspacePath: source }))[0];
  assert.deepEqual(dirty?.dirtyPaths, ["new-file.txt"]);
  const refused = await service.remove({ workspacePath: source, id: created.metadata.id });
  assert.equal(refused.status, "dirty");
  assert.equal(await exists(created.metadata.path), true, "a dirty workspace is never removed without a separate confirmation");

  const removed = await service.remove({ workspacePath: source, id: created.metadata.id, discardChanges: true });
  assert.equal(removed.status, "removed");
  assert.equal(await exists(created.metadata.path), false);
  assert.deepEqual(await service.list({ workspacePath: source }), []);
  assert.equal(await readFile(join(source, "notes.txt"), "utf8"), "original\n", "the project folder is untouched");
});

test("a Git checkout uses Git for the dirty check and ignores changes that were already in the source", async (t) => {
  const { temp, service } = await fixture(t);
  const repo = await initRepo(join(temp.path, "repo"));
  await git(repo, "config", "commit.gpgsign", "false");
  await commitFiles(repo, "initial", { "tracked.txt": "base\n" });
  await writeFile(join(repo, "already-untracked.txt"), "carried\n");
  const created = await service.create({ workspacePath: repo, providerId: "copy" });
  assert.equal(created.metadata.gitBacked, true);
  assert.equal((await service.list({ workspacePath: repo }))[0]?.dirtyCount, 0, "pre-existing changes are the baseline");
  await writeFile(join(created.metadata.path, "tracked.txt"), "changed\n");
  const entry = (await service.list({ workspacePath: repo }))[0];
  assert.deepEqual(entry?.dirtyPaths, ["tracked.txt"]);
  assert.equal((await service.remove({ workspacePath: repo, id: created.metadata.id })).status, "dirty");
  assert.equal((await service.remove({ workspacePath: repo, id: created.metadata.id, discardChanges: true })).status, "removed");
});

test("a failing create command leaves a blocked record, and a command that makes no folder is blocked too", async (t) => {
  const failing: WorkspaceProviderDefinition = { ...copyProvider, id: "bad", name: "Bad", create: { program: "/bin/cp", args: ["-R", "{source}/missing", "{path}"] } };
  const nothing: WorkspaceProviderDefinition = { ...copyProvider, id: "none", name: "Nothing", create: { program: "/usr/bin/true", args: ["{path}", "{source}"] } };
  const { temp, service } = await fixture(t, [copyProvider, failing, nothing]);
  const source = join(temp.path, "p");
  await mkdir(source, { recursive: true });
  await writeFile(join(source, "a.txt"), "a\n");
  const bad = await service.create({ workspacePath: source, providerId: "bad" });
  assert.equal(bad.metadata.readiness.state, "blocked");
  assert.match(bad.metadata.readiness.message, /Create command failed/);
  const none = await service.create({ workspacePath: source, providerId: "none" });
  assert.equal(none.metadata.readiness.state, "blocked");
  assert.match(none.metadata.readiness.message, /no folder exists/);
  assert.equal(none.folderTrust, undefined, "trust is inherited only by a ready workspace");
  await assert.rejects(service.create({ workspacePath: source, providerId: "unknown" }), /not declared/);
});

test("only a workspace created for this exact project can be removed; the arguments are never run through a shell", async (t) => {
  const marker = "injected";
  const { temp, service } = await fixture(t);
  const a = join(temp.path, "a");
  const b = join(temp.path, "b");
  for (const dir of [a, b]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "f.txt"), "f\n");
  }
  const created = await service.create({ workspacePath: a, providerId: "copy", name: `x; touch ${join(temp.path, marker)}` });
  assert.equal(created.metadata.readiness.state, "ready");
  assert.equal(await exists(join(temp.path, marker)), false, "the name is one argument, not shell text");
  assert.equal((await service.remove({ workspacePath: b, id: created.metadata.id })).status, "refused");
  assert.equal((await service.remove({ workspacePath: a, id: "../../etc" })).status, "refused");
  assert.equal((await service.remove({ workspacePath: a, id: created.metadata.id })).status, "removed");
});
