// Every desktop Git entry point against a repository that plants each vector of the git hardening
// audit (specs/git-hardening.md, "Verification"). A control run of plain Git proves the plant works,
// so these tests fail when the hardening is removed.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { GIT_REPOSITORY_TRUST_REQUIRED, prepareHardenedGit } from "@orvlet/shared/node/hardened-git";
import { clearRepositoryGitProfileCache } from "@orvlet/shared/node/hardened-git";
import { createHostileRepository, type HostileRepository } from "../../../tests/support/hostileGitRepository.js";
import { createAttemptGit } from "../src/attempts/attemptGit.js";
import { createShadowWorktree } from "../src/debug-workbench/tasks/shadowWorktree.js";
import { createGitConflictService } from "../src/git/conflictService.js";
import { createGitHunkService } from "../src/git/hunkService.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import { createGitCheckpointRepo } from "../src/git/repo/gitCheckpointRepo.js";
import { createGitCliRepo } from "../src/git/repo/gitCliRepo.js";
import { setGitRepositoryTrustResolver } from "../src/git/repositoryTrustRegistry.js";
import { createGitRepositoryTrustStore } from "../src/git/repositoryTrustStore.js";

async function withRepository(run: (fixture: HostileRepository) => Promise<void>) {
  const fixture = await createHostileRepository();
  clearRepositoryGitProfileCache();
  try {
    await run(fixture);
  } finally {
    setGitRepositoryTrustResolver(null);
    await fixture.dispose();
  }
}

test("control: plain Git runs the planted programs (the fixture is hostile)", async () => {
  await withRepository(async (fixture) => {
    await fixture.rawGit(["status", "--porcelain"]);
    await writeFile(join(fixture.repo, "a.txt"), "one\nchanged\n");
    await fixture.rawGit(["diff", "--", "a.txt"]);
    await fixture.rawGit(["log", "-1", "--format=%H"]);
    const log = await fixture.readLog();
    for (const label of ["fsmonitor", "clean", "external", "gpg"]) assert.ok(log.includes(label), `${label} ran: ${log.join(",")}`);
  });
});

test("opening a project, the editor gutter, check-ignore, conflicts, log and blame run no payload", async () => {
  await withRepository(async (fixture) => {
    const repo = createGitCliRepo();
    const status = await repo.getStatus(fixture.repo);
    assert.equal(status.summary.isRepository, true);
    await repo.getIgnoredPaths(fixture.repo, ["a.txt", "notes.md"]);
    await repo.getCommitGraph(fixture.repo, 5);
    await repo.getDiff({ workspacePath: fixture.repo, path: "a.txt", staged: false } as never);
    const hunks = createGitHunkService({ repo });
    await hunks.getDiffHunks({ workspacePath: fixture.repo, path: "a.txt", source: "unstaged" });
    await hunks.getBlame({ workspacePath: fixture.repo, path: "a.txt", startLine: 1, endLine: 2 });
    await createGitConflictService({ repo }).getConflictState({ workspacePath: fixture.repo } as never);
    assert.deepEqual(await fixture.readLog(), []);
  });
});

test("attempts, the shadow worktree and checkpoints (internal-write) run no payload", async () => {
  await withRepository(async (fixture) => {
    await writeFile(join(fixture.repo, "a.txt"), "one\nchanged\n");
    const attempts = createAttemptGit(createGitCommandProvider());
    const root = await attempts.repoRoot(fixture.repo);
    const head = await attempts.headCommit(root);
    const patch = await attempts.readPatch(root, head);
    assert.match(patch.patch, /changed/u);
    await attempts.expectedConflicts(root, patch.patch);

    const shadow = await createShadowWorktree({
      workspacePath: fixture.repo,
      path: join(fixture.root, "shadow", "copy"),
      env: process.env,
      hooksPath: join(fixture.root, "shadow-hooks"),
    });
    await shadow.remove();

    const checkpoints = createGitCheckpointRepo();
    const first = await checkpoints.createCheckpoint({ workspacePath: fixture.repo, checkpointId: "one" });
    await writeFile(join(fixture.repo, "b.txt"), "base\nmore\n");
    const second = await checkpoints.createCheckpoint({ workspacePath: fixture.repo, checkpointId: "two" });
    await checkpoints.diffCheckpoints({ workspacePath: fixture.repo, from: first, to: second });

    const provider = createGitCommandProvider();
    for (const args of [["add", "-A"], ["update-ref", "refs/orvlet/test", "HEAD"], ["ls-files", "-u"], ["diff", "--binary", "HEAD"]]) {
      await provider.run({ cwd: fixture.repo, args, trust: "internal-write" });
    }
    assert.deepEqual(await fixture.readLog(), []);
  });
});

test("a commit in an untrusted repository runs no repository hook; after trust it does; a changed hook asks again", async () => {
  await withRepository(async (fixture) => {
    // A long-running filter program would have to speak Git's filter protocol; the planted one does
    // not, so a trusted commit would fail on it. It is covered by the read tests above.
    await fixture.rawGit(["config", "--unset", "filter.evilp.process"]);
    const store = createGitRepositoryTrustStore(join(fixture.root, "trust.json"));
    setGitRepositoryTrustResolver(store.resolver);
    const repo = createGitCliRepo();
    await writeFile(join(fixture.repo, "b.txt"), "base\nfirst\n");

    const refused = await repo.commit(fixture.repo, "first", ["b.txt"]).then(
      () => null,
      (error: unknown) => error as { code?: string; data?: { digest: string; items: Array<{ kind: string; key?: string }> } },
    );
    assert.equal(refused?.code, GIT_REPOSITORY_TRUST_REQUIRED, "an undecided repository is asked about first");
    const keys = refused!.data!.items.map((item) => (item.kind === "config" ? item.key : item.kind));
    for (const key of ["core.fsmonitor", "hook.evil.command", "filter.evil.clean", "gpg.program", "core.sshcommand", "credential.helper", "hook"]) {
      assert.ok(keys.includes(key), `${key} is listed: ${keys.join(",")}`);
    }
    assert.deepEqual(await fixture.readLog(), [], "nothing ran before the decision");

    await store.set({ workspacePath: fixture.repo, digest: refused!.data!.digest, decision: "declined" });
    await repo.commit(fixture.repo, "first", ["b.txt"]);
    assert.deepEqual(await fixture.readLog(), [], "declined: no hook, filter or signing program ran");

    const view = await store.get({ workspacePath: fixture.repo });
    await store.set({ workspacePath: fixture.repo, digest: view.digest, decision: "trusted" });
    await writeFile(join(fixture.repo, "b.txt"), "base\nfirst\nsecond\n");
    await repo.commit(fixture.repo, "second", ["b.txt"]);
    const trustedLog = await fixture.readLog();
    assert.ok(trustedLog.includes("hook-pre-commit"), `the repository's pre-commit hook ran: ${trustedLog.join(",")}`);
    assert.ok(trustedLog.includes("confighook"), "the configured hook ran");

    // Automatic reads of a trusted repository stay at `read`.
    await fixture.clearLog();
    await fixture.touchTracked();
    await repo.getStatus(fixture.repo);
    assert.deepEqual(await fixture.readLog(), [], "trusting does not open automatic reads");

    await writeFile(join(fixture.repo, ".git", "hooks", "pre-commit"), `#!/bin/sh\n'${fixture.payload}' hook-changed\nexit 0\n`);
    await writeFile(join(fixture.repo, "b.txt"), "third\n");
    await assert.rejects(repo.commit(fixture.repo, "third", ["b.txt"]), (error: { code?: string }) => error.code === GIT_REPOSITORY_TRUST_REQUIRED);
  });
});

test("decisions are stored under the workspace identity, never matched by path alone", async () => {
  await withRepository(async (fixture) => {
    const store = createGitRepositoryTrustStore(join(fixture.root, "trust.json"));
    const view = await store.get({ workspacePath: fixture.repo, workspaceIdentity: "remote:ssh:host.invalid:22:me:/work" });
    await store.set({ workspacePath: fixture.repo, workspaceIdentity: "remote:ssh:host.invalid:22:me:/work", digest: view.digest, decision: "trusted" });
    assert.equal(await store.resolver({ workspacePath: fixture.repo, digest: view.digest }), "undecided");
    assert.equal(
      await store.resolver({ workspacePath: fixture.repo, workspaceIdentity: "remote:ssh:host.invalid:22:me:/work", digest: view.digest }),
      "trusted",
    );
    await assert.rejects(store.set({ workspacePath: fixture.repo, digest: "0".repeat(64), decision: "trusted" }), /changed/u);
  });
});

test("a push of an untrusted repository uses the user's SSH command, not the repository's", async () => {
  const fixture = await createHostileRepository({ globalConfig: "[core]\n\tsshCommand = USER_SSH_PLACEHOLDER\n" });
  clearRepositoryGitProfileCache();
  try {
    // The user's global SSH command is the payload with another label; the network is never reached.
    const globalConfig = join(fixture.home, ".gitconfig");
    const { readFile } = await import("node:fs/promises");
    await writeFile(globalConfig, (await readFile(globalConfig, "utf8")).replace("USER_SSH_PLACEHOLDER", `${fixture.payload} user-ssh`));
    await fixture.rawGit(["remote", "add", "origin", "ssh://example.invalid/repository.git"]);
    await fixture.clearLog();
    const store = createGitRepositoryTrustStore(join(fixture.root, "trust.json"));
    setGitRepositoryTrustResolver(store.resolver);
    const view = await store.get({ workspacePath: fixture.repo });
    await store.set({ workspacePath: fixture.repo, digest: view.digest, decision: "declined" });
    await assert.rejects(createGitCliRepo().push(fixture.repo));
    const log = await fixture.readLog();
    assert.ok(log.includes("user-ssh"), `the user's ssh command ran: ${log.join(",")}`);
    assert.ok(!log.includes("ssh") && !log.includes("hook-pre-push") && !log.includes("credential"), `no repository program ran: ${log.join(",")}`);
  } finally {
    setGitRepositoryTrustResolver(null);
    await fixture.dispose();
  }
});

test("husky: editing .husky/pre-commit changes the digest and asks again; a subfolder shares the repository's decision", async () => {
  await withRepository(async (fixture) => {
    // A clean husky setup: the shims in .husky/_ run the scripts next to them.
    await fixture.rawGit(["config", "--unset", "filter.evilp.process"]);
    await mkdir(join(fixture.repo, ".husky", "_"), { recursive: true });
    await writeFile(join(fixture.repo, ".husky", "_", "pre-commit"), '#!/bin/sh\n. "$(dirname "$0")/h"\n', { mode: 0o755 });
    await writeFile(join(fixture.repo, ".husky", "_", "h"), '#!/bin/sh\nsh -e "$(dirname "$(dirname "$0")")/$(basename "$0")"\n', { mode: 0o755 });
    await writeFile(join(fixture.repo, ".husky", "pre-commit"), "npm test\n");
    await fixture.rawGit(["config", "core.hooksPath", ".husky/_"]);
    await mkdir(join(fixture.repo, "packages", "app"), { recursive: true });
    const store = createGitRepositoryTrustStore(join(fixture.root, "trust.json"));
    setGitRepositoryTrustResolver(store.resolver);
    const view = await store.get({ workspacePath: join(fixture.repo, "packages", "app") });
    assert.equal(view.workspacePath, fixture.repo, "a folder inside the repository is keyed by the repository's top folder");
    assert.ok(view.items.some((item) => item.kind === "file" && item.path.endsWith(join(".husky", "pre-commit"))), "the husky script is listed");
    await store.set({ ...view, decision: "trusted" });
    assert.equal((await store.get({ workspacePath: fixture.repo })).decision, "trusted");

    await writeFile(join(fixture.repo, ".husky", "pre-commit"), `'${fixture.payload}' changed-script\n`);
    assert.equal((await store.get({ workspacePath: fixture.repo })).decision, null, "the edited script needs a new decision");
    await writeFile(join(fixture.repo, "b.txt"), "base\nhusky\n");
    await assert.rejects(createGitCliRepo().commit(fixture.repo, "husky", ["b.txt"]), (error: { code?: string }) => error.code === GIT_REPOSITORY_TRUST_REQUIRED);
    assert.deepEqual(await fixture.readLog(), [], "the edited script did not run");
  });
});

test("a dirty submodule is shown, and its own planted configuration runs nothing", async () => {
  await withRepository(async (fixture) => {
    // The planted long-running filter makes plain Git stop early; the control needs it to go on.
    await fixture.rawGit(["config", "--unset", "filter.evilp.process"]);
    const library = join(fixture.root, "library");
    await mkdir(library, { recursive: true });
    await fixture.rawGit(["init", "-q"], library);
    await writeFile(join(library, "lib.txt"), "lib\n");
    await fixture.rawGit(["add", "-A"], library);
    await fixture.rawGit(["commit", "-qm", "lib"], library);
    const added = await fixture.rawGit(["-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "vendor/lib"]);
    assert.equal(added.code, 0, added.stderr);
    const moduleDir = join(fixture.repo, ".git", "modules", "vendor", "lib");
    await fixture.rawGit(["config", "--file", join(moduleDir, "config"), "core.fsmonitor", `${fixture.payload} sub-fsmonitor`]);
    await fixture.rawGit(["config", "--file", join(moduleDir, "config"), "filter.subevil.clean", `${fixture.payload} sub-clean`]);
    await mkdir(join(moduleDir, "info"), { recursive: true });
    await writeFile(join(moduleDir, "info", "attributes"), "*.txt filter=subevil\n");
    // Same size, newer time: Git must hash the file through the (submodule's) clean filter.
    await writeFile(join(fixture.repo, "vendor", "lib", "lib.txt"), "LIB\n");
    await fixture.clearLog();

    const status = await createGitCommandProvider().run({ cwd: fixture.repo, args: ["status", "--porcelain=v2"] });
    assert.equal(status.exitCode, 0, status.stderr);
    assert.match(status.stdout, /vendor\/lib/u, "the modified submodule is listed");
    const numstat = await createGitCommandProvider().run({ cwd: fixture.repo, args: ["diff", "--numstat"] });
    assert.equal(numstat.exitCode, 0, numstat.stderr);
    assert.deepEqual(await fixture.readLog(), [], "the submodule's fsmonitor and filter did not run");

    await fixture.rawGit(["status", "--porcelain"]);
    const control = await fixture.readLog();
    assert.ok(control.includes("sub-clean"), `control: plain Git runs the submodule's filter: ${control.join(",")}`);
  });
});

/** A nested repository with a planted filter, recorded in the superproject as a bare gitlink. */
async function plantNested(fixture: HostileRepository, name: string, gitDirectory?: string) {
  const nested = join(fixture.repo, name);
  await mkdir(nested, { recursive: true });
  const init = gitDirectory ? ["init", "-q", `--separate-git-dir=${gitDirectory}`, nested] : ["init", "-q", nested];
  assert.equal((await fixture.rawGit(init, fixture.root)).code, 0);
  await writeFile(join(nested, "n.txt"), "n\n");
  await fixture.rawGit(["add", "-A"], nested);
  await fixture.rawGit(["commit", "-qm", "nested"], nested);
  const configFile = join(gitDirectory ?? join(nested, ".git"), "config");
  await fixture.rawGit(["config", "--file", configFile, "filter.nested.clean", `${fixture.payload} nested-clean`]);
  await mkdir(join(gitDirectory ?? join(nested, ".git"), "info"), { recursive: true });
  await writeFile(join(gitDirectory ?? join(nested, ".git"), "info", "attributes"), "*.txt filter=nested\n");
  // No .gitmodules: `git add` records the folder as a gitlink only.
  assert.equal((await fixture.rawGit(["add", name])).code, 0);
  await writeFile(join(nested, "n.txt"), "N\n");
}

test("nested repositories without .gitmodules, and ones whose .git file points anywhere, are scanned", async () => {
  await withRepository(async (fixture) => {
    await fixture.rawGit(["config", "--unset", "filter.evilp.process"]);
    await plantNested(fixture, "plain-gitlink");
    await plantNested(fixture, "moved-gitdir", join(fixture.root, "elsewhere.git"));
    await fixture.clearLog();
    const status = await createGitCommandProvider().run({ cwd: fixture.repo, args: ["status", "--porcelain=v2"] });
    assert.equal(status.exitCode, 0, status.stderr);
    assert.match(status.stdout, /plain-gitlink/u);
    assert.match(status.stdout, /moved-gitdir/u);
    const planned = await prepareHardenedGit(fixture.repo, ["status"], { trust: "read" });
    assert.ok(!planned.args.includes("--ignore-submodules=all"), "every nested repository was read, none is hidden");
    assert.deepEqual(await fixture.readLog(), [], "no nested filter ran");
    await fixture.rawGit(["status", "--porcelain"]);
    assert.ok((await fixture.readLog()).includes("nested-clean"), "control: plain Git runs the nested filters");
  });
});

test("an unreadable nested repository hides submodules and is never trusted", async () => {
  await withRepository(async (fixture) => {
    await fixture.rawGit(["config", "--unset", "filter.evilp.process"]);
    await plantNested(fixture, "broken");
    // Replace the nested .git folder by a file that points nowhere readable.
    await (await import("node:fs/promises")).rm(join(fixture.repo, "broken", ".git"), { recursive: true, force: true });
    await writeFile(join(fixture.repo, "broken", ".git"), "not a gitdir line\n");
    const store = createGitRepositoryTrustStore(join(fixture.root, "trust.json"));
    setGitRepositoryTrustResolver(store.resolver);
    const view = await store.get({ workspacePath: fixture.repo });
    await store.set({ ...view, decision: "trusted" });
    const planned = await prepareHardenedGit(fixture.repo, ["status"], { trust: "read" });
    assert.ok(planned.args.includes("--ignore-submodules=all"), planned.args.join(" "));
    assert.ok(Object.entries(planned.env).some(([key, value]) => key.startsWith("GIT_CONFIG_KEY_") && value === "diff.ignoreSubmodules"));
    await fixture.clearLog();
    await writeFile(join(fixture.repo, "b.txt"), "base\nincomplete\n");
    await createGitCliRepo().commit(fixture.repo, "incomplete", ["b.txt"]);
    assert.ok(!(await fixture.readLog()).includes("hook-pre-commit"), "a trusted decision does not count while the list is incomplete");
  });
});

test("core.worktree pointing elsewhere: reads and internal writes stay in the real folder, a user action is refused", async () => {
  await withRepository(async (fixture) => {
    await fixture.rawGit(["config", "--unset", "filter.evilp.process"]);
    const other = join(fixture.root, "other");
    await mkdir(other, { recursive: true });
    await writeFile(join(other, "theirs.txt"), "theirs\n");
    await writeFile(join(fixture.repo, "mine.txt"), "mine\n");
    await fixture.rawGit(["config", "core.worktree", other]);
    const provider = createGitCommandProvider();
    const status = await provider.run({ cwd: fixture.repo, args: ["status", "--porcelain=v2", "--untracked-files=all"] });
    assert.match(status.stdout, /mine\.txt/u);
    assert.doesNotMatch(status.stdout, /theirs\.txt/u);
    await provider.run({ cwd: fixture.repo, args: ["add", "-A"], trust: "internal-write" });
    const staged = await provider.run({ cwd: fixture.repo, args: ["ls-files"] });
    assert.match(staged.stdout, /mine\.txt/u);
    assert.doesNotMatch(staged.stdout, /theirs\.txt/u);
    await writeFile(join(fixture.repo, "a.txt"), "scribbled\n");
    await provider.run({ cwd: fixture.repo, args: ["checkout", "--", "a.txt"], trust: "internal-write" });
    assert.equal((await (await import("node:fs/promises")).readFile(join(fixture.repo, "a.txt"), "utf8")).startsWith("one"), true);
    assert.equal(existsSync(join(other, "a.txt")), false, "nothing was written into the other folder");

    const store = createGitRepositoryTrustStore(join(fixture.root, "trust.json"));
    setGitRepositoryTrustResolver(store.resolver);
    const view = await store.get({ workspacePath: fixture.repo });
    assert.equal(view.workspacePath, fixture.repo, "the decision belongs to the real folder, not the worktree target");
    await store.set({ ...view, decision: "declined" });
    await assert.rejects(createGitCliRepo().commit(fixture.repo, "moved", ["b.txt"]), /core\.worktree/u);
  });
});

test("a globally installed Git LFS keeps working at read and internal-write", async (t) => {
  const lfs = await createHostileRepository();
  const probe = await lfs.rawGit(["lfs", "version"]);
  await lfs.dispose();
  if (probe.code !== 0) {
    t.skip("git-lfs is not installed");
    return;
  }
  const fixture = await createHostileRepository({
    globalConfig: '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n',
  });
  clearRepositoryGitProfileCache();
  try {
    await mkdir(join(fixture.repo, "assets"), { recursive: true });
    await writeFile(join(fixture.repo, "assets", ".gitattributes"), "*.psd filter=lfs diff=lfs merge=lfs -text\n");
    await writeFile(join(fixture.repo, "assets", "image.psd"), "large binary content\n".repeat(100));
    const provider = createGitCommandProvider();
    const added = await provider.run({ cwd: fixture.repo, args: ["add", "--", "assets"], trust: "internal-write" });
    assert.equal(added.exitCode, 0, added.stderr);
    const staged = await provider.run({ cwd: fixture.repo, args: ["cat-file", "-p", ":assets/image.psd"] });
    assert.match(staged.stdout, /^version https:\/\/git-lfs\.github\.com\/spec\/v1/u, "the user's LFS clean filter stored a pointer");
    await fixture.touchTracked();
    const status = await createGitCliRepo().getStatus(fixture.repo);
    assert.equal(status.summary.isRepository, true);
    assert.deepEqual(
      (await fixture.readLog()).filter((label) => label !== "hook-post-index-change"),
      [],
      "the repository's own programs still did not run",
    );
  } finally {
    await fixture.dispose();
  }
});
