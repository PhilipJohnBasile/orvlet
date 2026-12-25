// New project from nothing and publishing (row 3038, specs/project-create-and-publish.md) against real Git in
// temporary folders and a scripted forge whose "hosted repository" is a local bare repository. No network.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { GitHubResult } from "@orvlet/shared";
import { createProjectFromNothing, publishRepository, type PublishForge } from "../src/git/projectCreateAndPublish.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";

const run = promisify(execFile);
const sh = async (cwd: string, ...args: string[]) =>
  (await run("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })).stdout.trim();

async function setup() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-project-publish-")));
  // No Git identity anywhere: the project's first commit must still be made, with the placeholder author.
  const home = join(base, "home");
  await mkdir(home);
  const previous = { HOME: process.env.HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
  process.env.HOME = home;
  process.env.GIT_CONFIG_GLOBAL = join(home, ".gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  await writeFile(join(home, ".gitconfig"), "[protocol \"file\"]\n\tallow = always\n");
  const calls: string[] = [];
  const forge: PublishForge = {
    async createPrivateRepository(request): Promise<GitHubResult<{ url: string }>> {
      calls.push(`create ${request.name}`);
      const bare = join(base, "hosted", `${request.name}.git`);
      await mkdir(bare, { recursive: true });
      await sh(bare, "init", "--quiet", "--bare");
      return { ok: true, value: { url: `file://${bare}` } };
    },
  };
  return {
    base,
    forge,
    calls,
    git: createGitCommandProvider(),
    root: join(base, "projects"),
    cleanup: async () => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(base, { recursive: true, force: true });
    },
  };
}

test("creates a named project with a README, an icon and a first commit, and refuses a name that exists or is invalid", async () => {
  const ctx = await setup();
  try {
    const created = await createProjectFromNothing(ctx.git, ctx.root, { name: "Garden Notes" });
    assert.equal(created.path, join(ctx.root, "Garden-Notes"));
    assert.deepEqual(created.files, ["README.md", ".orvlet/icon.svg"]);
    assert.match(await readFile(join(created.path, "README.md"), "utf8"), /^# Garden Notes/u);
    assert.match(await readFile(join(created.path, ".orvlet", "icon.svg"), "utf8"), /<svg[^>]*>.*G/su);
    assert.equal(await sh(created.path, "rev-parse", "HEAD"), created.commit);
    assert.equal(await sh(created.path, "rev-list", "--count", "HEAD"), "1");
    assert.equal(await sh(created.path, "status", "--porcelain"), "");
    assert.equal(await sh(created.path, "branch", "--show-current"), "main");
    assert.equal(await sh(created.path, "remote"), "", "no remote unless publishing was asked for");
    await assert.rejects(createProjectFromNothing(ctx.git, ctx.root, { name: "Garden Notes" }), /already exists/u);
    await assert.rejects(createProjectFromNothing(ctx.git, ctx.root, { name: "../escape" }), /Start with a letter|only letters/u);
    assert.equal(await stat(join(ctx.base, "escape")).then(() => true, () => false), false);
    assert.deepEqual(ctx.calls, []);
  } finally {
    await ctx.cleanup();
  }
});

test("a confirmed publish on create makes a private repository, adds origin and pushes", async () => {
  const ctx = await setup();
  try {
    const created = await createProjectFromNothing(ctx.git, ctx.root, { name: "Shipped App", publish: { confirmed: true } }, ctx.forge);
    assert.equal(created.published?.state, "pushed");
    assert.deepEqual(ctx.calls, ["create Shipped-App"]);
    assert.equal(await sh(created.path, "remote", "get-url", "origin"), created.published?.url);
    const hosted = join(ctx.base, "hosted", "Shipped-App.git");
    assert.equal(await sh(hosted, "rev-parse", "main"), created.commit, "the hosted repository holds the first commit");
  } finally {
    await ctx.cleanup();
  }
});

test("publishing an existing repository without a remote adds origin and pushes; with no commits it creates the remote first and pushes nothing", async () => {
  const ctx = await setup();
  try {
    const withCommits = join(ctx.base, "has-commits");
    await mkdir(withCommits);
    await sh(withCommits, "init", "--quiet", "-b", "trunk");
    await writeFile(join(withCommits, "a.txt"), "a\n");
    await sh(withCommits, "add", "a.txt");
    await sh(withCommits, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "one");
    const first = await publishRepository(ctx.git, ctx.forge, { workspacePath: withCommits, confirmed: true });
    assert.equal(first.state, "pushed");
    assert.equal(first.branch, "trunk");
    assert.equal(await sh(join(ctx.base, "hosted", "has-commits.git"), "rev-parse", "trunk"), await sh(withCommits, "rev-parse", "HEAD"));
    assert.equal(await sh(withCommits, "rev-parse", "--abbrev-ref", "trunk@{upstream}"), "origin/trunk");

    const empty = join(ctx.base, "no-commits");
    await mkdir(empty);
    await sh(empty, "init", "--quiet", "-b", "main");
    const second = await publishRepository(ctx.git, ctx.forge, { workspacePath: empty, name: "Fresh Idea", confirmed: true });
    assert.equal(second.state, "created-empty");
    assert.equal(await sh(empty, "remote", "get-url", "origin"), second.url);
    assert.match(second.message, /Make a first commit/u);
    assert.equal(await sh(join(ctx.base, "hosted", "Fresh-Idea.git"), "for-each-ref"), "", "nothing was pushed");
  } finally {
    await ctx.cleanup();
  }
});

test("refuses without confirmation, for a repository that already has a remote, a non-repository and a remote identity; reports a failed step by name", async () => {
  const ctx = await setup();
  try {
    const repo = join(ctx.base, "repo");
    await mkdir(repo);
    await sh(repo, "init", "--quiet", "-b", "main");
    await assert.rejects(publishRepository(ctx.git, ctx.forge, { workspacePath: repo } as never), /confirmation/u);
    assert.deepEqual(ctx.calls, [], "no hosted repository without a confirmation");
    await assert.rejects(publishRepository(ctx.git, ctx.forge, { workspacePath: repo, workspaceIdentity: "ssh:box", confirmed: true }), /local folders only/u);
    const plain = join(ctx.base, "plain");
    await mkdir(plain);
    await assert.rejects(publishRepository(ctx.git, ctx.forge, { workspacePath: plain, confirmed: true }), /not a Git repository/u);
    await sh(repo, "remote", "add", "origin", "https://example.invalid/x.git");
    await assert.rejects(publishRepository(ctx.git, ctx.forge, { workspacePath: repo, confirmed: true }), /already has a remote/u);
    assert.deepEqual(ctx.calls, []);
    const failing: PublishForge = { createPrivateRepository: async () => ({ ok: false, error: { code: "auth", message: "Run gh auth login." } }) };
    const fresh = join(ctx.base, "fresh");
    await mkdir(fresh);
    await sh(fresh, "init", "--quiet", "-b", "main");
    await assert.rejects(publishRepository(ctx.git, failing, { workspacePath: fresh, confirmed: true }), /Could not create the hosted repository: Run gh auth login/u);
    assert.equal(await sh(fresh, "remote"), "", "nothing was added when the hosted repository could not be created");
  } finally {
    await ctx.cleanup();
  }
});
