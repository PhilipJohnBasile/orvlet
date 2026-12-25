// Regression tests for the third hardened-Git review (specs/git-hardening.md): the suspected gaps,
// each against a scratch repository with a scratch HOME and GIT_CONFIG_GLOBAL, a planted program
// that writes a marker label, and a plain-Git control that proves the plant works.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { clearRepositoryGitProfileCache } from "@orvlet/shared/node/hardened-git";
import { createHostileRepository, type HostileRepository } from "../../../tests/support/hostileGitRepository.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import { setGitRepositoryTrustResolver } from "../src/git/repositoryTrustRegistry.js";
import { createGitRepositoryTrustStore } from "../src/git/repositoryTrustStore.js";

async function withRepository(run: (fixture: HostileRepository) => Promise<void>) {
  const fixture = await createHostileRepository();
  clearRepositoryGitProfileCache();
  try {
    // The planted long-running filter makes plain Git stop early; the controls need it to go on.
    await fixture.rawGit(["config", "--unset", "filter.evilp.process"]);
    await run(fixture);
  } finally {
    setGitRepositoryTrustResolver(null);
    await fixture.dispose();
  }
}

/** A repository with one committed text file, a planted clean filter and a same-size edit. */
async function plantRepository(fixture: HostileRepository, folder: string, label: string, gitDirectory?: string) {
  await mkdir(folder, { recursive: true });
  const init = gitDirectory ? ["init", "-q", `--separate-git-dir=${gitDirectory}`, folder] : ["init", "-q", folder];
  assert.equal((await fixture.rawGit(init, fixture.root)).code, 0);
  await writeFile(join(folder, "n.txt"), "n\n");
  await fixture.rawGit(["add", "-A"], folder);
  await fixture.rawGit(["commit", "-qm", "nested"], folder);
  const git = gitDirectory ?? join(folder, ".git");
  await fixture.rawGit(["config", "--file", join(git, "config"), `filter.${label}.clean`, `${fixture.payload} ${label}`]);
  await mkdir(join(git, "info"), { recursive: true });
  await writeFile(join(git, "info", "attributes"), `*.txt filter=${label}\n`);
  await writeFile(join(folder, "n.txt"), "N\n");
}

const status = (cwd: string, env?: NodeJS.ProcessEnv) =>
  createGitCommandProvider().run({ cwd, args: ["status", "--porcelain=v2"], ...(env ? { env } : {}) });

test("1. a .git file is read exactly as Git reads it (trailing spaces belong to the path)", async () => {
  await withRepository(async (fixture) => {
    const real = join(fixture.root, "real.git ");
    await plantRepository(fixture, join(fixture.repo, "nested"), "gitfile-clean", real);
    // A decoy without the trailing space: a looser reader would scan it instead of `real.git `.
    await fixture.rawGit(["init", "-q", "--bare", join(fixture.root, "real.git")], fixture.root);
    await writeFile(join(fixture.repo, "nested", ".git"), `gitdir: ${real}\n`);
    assert.equal((await fixture.rawGit(["add", "nested"])).code, 0);
    await fixture.clearLog();
    assert.equal((await status(fixture.repo)).exitCode, 0);
    assert.deepEqual(await fixture.readLog(), [], "the nested repository Git uses was scanned");
    await fixture.rawGit(["status", "--porcelain"]);
    assert.ok((await fixture.readLog()).includes("gitfile-clean"), "control: plain Git uses the path with the space");
  });
});

test("2. a .git created in a folder between the working directory and the top is noticed at once", async () => {
  await withRepository(async (fixture) => {
    const middle = join(fixture.repo, "a");
    const deep = join(middle, "b");
    await mkdir(deep, { recursive: true });
    await writeFile(join(deep, "keep.md"), "keep\n");
    assert.equal((await status(deep)).exitCode, 0); // cached for the outer repository
    await plantRepository(fixture, middle, "middle-clean");
    await fixture.clearLog();
    assert.equal((await status(deep)).exitCode, 0);
    assert.deepEqual(await fixture.readLog(), [], "the new repository's filter was overridden");
    await fixture.rawGit(["status", "--porcelain"], deep);
    assert.ok((await fixture.readLog()).includes("middle-clean"), "control: plain Git now uses the new repository");
  });
});

test("3. with core.worktree elsewhere, the nested repositories of the real folder are scanned", async () => {
  await withRepository(async (fixture) => {
    await plantRepository(fixture, join(fixture.repo, "sub"), "moved-sub-clean");
    assert.equal((await fixture.rawGit(["add", "sub"])).code, 0);
    const other = join(fixture.root, "other");
    await mkdir(other, { recursive: true });
    await fixture.rawGit(["config", "core.worktree", other]);
    await fixture.clearLog();
    const result = await status(fixture.repo);
    assert.equal(result.exitCode, 0);
    // Scanned, not merely hidden: the modified nested repository is still listed.
    assert.match(result.stdout, / sub\n/u, result.stdout);
    assert.deepEqual(await fixture.readLog(), [], "the nested repository in the real folder was scanned");
    const control = await fixture.rawGit(["--work-tree", fixture.repo, "status", "--porcelain"]);
    assert.equal(control.code, 0, control.stderr);
    assert.ok((await fixture.readLog()).includes("moved-sub-clean"), "control: plain Git in the real folder enters it");
  });
});

async function addLibrary(fixture: HostileRepository) {
  const library = join(fixture.root, "library");
  await mkdir(library, { recursive: true });
  await fixture.rawGit(["init", "-q"], library);
  await writeFile(join(library, "lib.md"), "lib\n");
  await fixture.rawGit(["add", "-A"], library);
  await fixture.rawGit(["commit", "-qm", "lib"], library);
  const added = await fixture.rawGit(["-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "vendor/lib"]);
  assert.equal(added.code, 0, added.stderr);
  await fixture.rawGit(["commit", "-qm", "add lib"]);
  // A newer commit in the library, so `submodule update` has something to do.
  await writeFile(join(library, "lib.md"), "lib two\n");
  await fixture.rawGit(["commit", "-qam", "lib two"], library);
  const inside = join(fixture.repo, "vendor", "lib");
  await fixture.rawGit(["-c", "protocol.file.allow=always", "fetch", "-q"], inside);
  await fixture.rawGit(["checkout", "-q", "origin/HEAD"], inside);
}

test("4. submodule.<name>.update = !command from the repository's configuration never runs untrusted", async () => {
  await withRepository(async (fixture) => {
    await addLibrary(fixture);
    await fixture.rawGit(["config", "submodule.vendor/lib.update", `!${fixture.payload} update-command`]);
    const store = createGitRepositoryTrustStore(join(fixture.root, "trust.json"));
    setGitRepositoryTrustResolver(store.resolver);
    const view = await store.get({ workspacePath: fixture.repo });
    await store.set({ ...view, decision: "declined" });
    await fixture.clearLog();
    await createGitCommandProvider().run({
      cwd: fixture.repo,
      args: ["submodule", "update", "--", "vendor/lib"],
      trust: "user-action",
      workspace: { workspacePath: fixture.repo },
    });
    assert.ok(!(await fixture.readLog()).includes("update-command"), "the command did not run");
    assert.ok(view.items.some((item) => item.kind === "config" && item.key === "submodule.vendor/lib.update"), "listed for the prompt");
    // The hardened update checked out the recorded commit; move the submodule again for the control.
    await fixture.rawGit(["checkout", "-q", "origin/HEAD"], join(fixture.repo, "vendor", "lib"));
    await fixture.rawGit(["submodule", "update", "--", "vendor/lib"]);
    assert.ok((await fixture.readLog()).includes("update-command"), "control: plain Git runs it");
  });
});

test("4b. update = !command in .gitmodules: Git itself refuses it; it is listed and never runs", async () => {
  await withRepository(async (fixture) => {
    await addLibrary(fixture);
    await fixture.rawGit(["config", "--file", ".gitmodules", "submodule.vendor/lib.update", `!${fixture.payload} gitmodules-update`]);
    await fixture.clearLog();
    const store = createGitRepositoryTrustStore(join(fixture.root, "trust.json"));
    setGitRepositoryTrustResolver(store.resolver);
    const view = await store.get({ workspacePath: fixture.repo });
    assert.ok(view.items.some((item) => item.kind === "config" && item.key === "submodule.vendor/lib.update" && item.origin.endsWith(".gitmodules")));
    await store.set({ ...view, decision: "declined" });
    await createGitCommandProvider().run({
      cwd: fixture.repo,
      args: ["submodule", "update", "--", "vendor/lib"],
      trust: "user-action",
      workspace: { workspacePath: fixture.repo },
    });
    assert.ok(!(await fixture.readLog()).includes("gitmodules-update"));
    const control = await fixture.rawGit(["submodule", "update", "--", "vendor/lib"]);
    // Recorded, not asserted either way: Git's own refusal of `!` in .gitmodules is the first defence.
    console.log(`control: plain Git ${control.code === 0 ? "accepted" : "refused"} update=! from .gitmodules; ran: ${(await fixture.readLog()).includes("gitmodules-update")}`);
  });
});

test("5. a repository textconv never runs, even through a command that starts its own diff (range-diff)", async () => {
  await withRepository(async (fixture) => {
    const base = (await fixture.rawGit(["rev-parse", "HEAD"])).stdout.trim();
    for (const [branch, text] of [["one", "one\nfirst\n"], ["two", "one\nsecond\n"]] as const) {
      await fixture.rawGit(["switch", "-q", "-c", branch, base]);
      await writeFile(join(fixture.repo, "a.txt"), text);
      await fixture.rawGit(["-c", "core.hooksPath=/dev/null", "commit", "-qam", branch]);
    }
    await fixture.clearLog();
    for (const trust of ["read", "user-action"] as const) {
      await createGitCommandProvider().run({ cwd: fixture.repo, args: ["range-diff", `${base}..one`, `${base}..two`], trust });
    }
    assert.ok(!(await fixture.readLog()).includes("textconv"), "no textconv ran");
    await fixture.rawGit(["range-diff", `${base}..one`, `${base}..two`]);
    assert.ok((await fixture.readLog()).includes("textconv"), "control: plain range-diff runs it");
  });
});

test("6. a `!` alias for a subcommand Git does not have built in never runs (git lfs without git-lfs)", async () => {
  await withRepository(async (fixture) => {
    await fixture.rawGit(["config", "alias.lfs", `!${fixture.payload} alias-lfs`]);
    const savedPath = process.env.PATH;
    // A PATH with Git but without git-lfs: the alias is what `git lfs` would run.
    process.env.PATH = "/usr/bin:/bin";
    try {
      await createGitCommandProvider().run({ cwd: fixture.repo, args: ["lfs", "ls-files"] });
      assert.ok(!(await fixture.readLog()).includes("alias-lfs"), "the alias did not run");
      await fixture.rawGit(["lfs", "ls-files"]);
      assert.ok((await fixture.readLog()).includes("alias-lfs"), "control: plain Git runs the alias");
    } finally {
      process.env.PATH = savedPath;
    }
  });
});
