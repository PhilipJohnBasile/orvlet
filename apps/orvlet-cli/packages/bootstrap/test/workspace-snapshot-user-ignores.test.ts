// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/workspace-snapshot-user-ignores.test.ts
// Snapshots (interrupted turns and Git step checkpoints share this capture) honour the user's own
// ignore rules from their global configuration, although every snapshot call runs with
// GIT_CONFIG_GLOBAL=/dev/null, and never store credential-looking files even when nothing ignores them.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { captureWorkspaceSnapshot, readUncapturedPaths, restoreWorkspaceSnapshot, WorkspaceSnapshotRefusedError } from "../src/orvlet-protocol/workspace-snapshot.ts";
import { looksLikeCredentialFile, userExcludesFile } from "../src/orvlet-protocol/workspace-snapshot-credentials.ts";

const gitIn = (cwd: string, env: NodeJS.ProcessEnv, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...env, GIT_CONFIG_NOSYSTEM: "1" } });

/** A repository plus a private HOME (never the real one); restores HOME and XDG_CONFIG_HOME after. */
async function setup(globalConfig: (home: string) => string, extra?: (home: string, root: string) => Promise<void>) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-ignore-home-")));
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-ignore-repo-")));
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
  process.env.HOME = home;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.GIT_CONFIG_GLOBAL;
  const env = { ...process.env };
  await writeFile(join(home, ".gitconfig"), globalConfig(home));
  gitIn(root, env, "init", "-q", "-b", "main");
  await writeFile(join(root, "tracked.txt"), "v1\n");
  gitIn(root, env, "add", ".");
  gitIn(root, env, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "init");
  await extra?.(home, root);
  const cleanup = async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  };
  return { home, root, env, cleanup };
}

const treeFiles = (root: string, env: NodeJS.ProcessEnv, commit: string) =>
  gitIn(root, env, "ls-tree", "-r", "--name-only", commit).split("\n").filter(Boolean).sort();

/** What the user's own Git lists as untracked, not ignored (their real configuration applies). */
const userUntracked = (root: string, env: NodeJS.ProcessEnv) =>
  gitIn(root, env, "ls-files", "--others", "--exclude-standard").split("\n").filter(Boolean).sort();

test("a file ignored only by the user's global core.excludesFile is never captured", async () => {
  const { root, env, cleanup } = await setup(() => "[core]\n  excludesFile = ~/global-ignore\n", async (home, repo) => {
    await writeFile(join(home, "global-ignore"), "private-notes.txt\nbuild-output/\n");
    await writeFile(join(repo, "private-notes.txt"), "TOKEN=do-not-capture\n");
    await mkdir(join(repo, "build-output"));
    await writeFile(join(repo, "build-output", "a.bin"), "x");
    await writeFile(join(repo, "kept.txt"), "kept\n");
  });
  try {
    assert.deepEqual(userUntracked(root, env), ["kept.txt"], "the user's Git ignores the file");
    const snapshot = (await captureWorkspaceSnapshot(root))!;
    assert.deepEqual(treeFiles(root, env, snapshot.commit), ["kept.txt", "tracked.txt"]);
    const uncaptured = (await readUncapturedPaths(root, snapshot.commit)) ?? [];
    assert.ok(uncaptured.includes("private-notes.txt"), "a restore keeps the ignored file instead of deleting it");
  } finally {
    await cleanup();
  }
});

test("the global excludes file named through include and includeIf is honoured", async () => {
  const { root, env, cleanup } = await setup(
    (home) => `[include]\n  path = ${home}/included.gitconfig\n[includeIf "gitdir:/"]\n  path = ${home}/conditional.gitconfig\n`,
    async (home, repo) => {
      await writeFile(join(home, "included.gitconfig"), `[core]\n  excludesFile = ${home}/first-ignore\n`);
      // includeIf is read later, so its value wins, as in Git.
      await writeFile(join(home, "conditional.gitconfig"), `[core]\n  excludesFile = ${home}/second-ignore\n`);
      await writeFile(join(home, "first-ignore"), "first.txt\n");
      await writeFile(join(home, "second-ignore"), "second.txt\n");
      await writeFile(join(repo, "first.txt"), "1\n");
      await writeFile(join(repo, "second.txt"), "2\n");
    },
  );
  try {
    const expected = userUntracked(root, env);
    assert.deepEqual(expected, ["first.txt"]);
    const snapshot = (await captureWorkspaceSnapshot(root))!;
    assert.deepEqual(treeFiles(root, env, snapshot.commit), ["first.txt", "tracked.txt"], "matches what the user's Git ignores");
  } finally {
    await cleanup();
  }
});

test("the default XDG ignore file, info/exclude, and a repository's own core.excludesFile still apply", async () => {
  const { root, env, cleanup } = await setup(
    (home) => `[core]\n  excludesFile = ${home}/global-ignore\n`,
    async (home, repo) => {
      await writeFile(join(home, "global-ignore"), "global.txt\n");
      await writeFile(join(repo, "repo-ignore"), "local.txt\n");
      gitIn(repo, { ...process.env }, "config", "core.excludesFile", join(repo, "repo-ignore"));
      await writeFile(join(repo, ".git", "info", "exclude"), "info.txt\n");
      for (const name of ["global.txt", "local.txt", "info.txt", "plain.txt"]) await writeFile(join(repo, name), name);
    },
  );
  try {
    // The repository's own setting wins over the global one, exactly as in Git.
    const expected = userUntracked(root, env);
    assert.deepEqual(expected, ["global.txt", "plain.txt", "repo-ignore"]);
    const snapshot = (await captureWorkspaceSnapshot(root))!;
    assert.deepEqual(treeFiles(root, env, snapshot.commit), [...expected, "tracked.txt"].sort());
  } finally {
    await cleanup();
  }
  const xdg = await setup(() => "", async (home, repo) => {
    await mkdir(join(home, ".config", "git"), { recursive: true });
    await writeFile(join(home, ".config", "git", "ignore"), "xdg.txt\n");
    await writeFile(join(repo, "xdg.txt"), "x");
  });
  try {
    assert.deepEqual(userUntracked(xdg.root, xdg.env), []);
    const snapshot = (await captureWorkspaceSnapshot(xdg.root))!;
    assert.deepEqual(treeFiles(xdg.root, xdg.env, snapshot.commit), ["tracked.txt"]);
  } finally {
    await xdg.cleanup();
  }
});

test("an excludes path Orvlet cannot resolve the way Git does refuses the snapshot", async () => {
  // Written after the repository exists: Git itself stops on this value.
  const { root, cleanup } = await setup(() => "", async (home) => {
    await writeFile(join(home, ".gitconfig"), "[core]\n  excludesFile = ~someone-else/ignore\n");
  });
  try {
    await assert.rejects(captureWorkspaceSnapshot(root), WorkspaceSnapshotRefusedError);
  } finally {
    await cleanup();
  }
});

test("credential-looking files are never captured even when nothing ignores them, and are listed as skipped", async () => {
  const names = [".env", ".env.local", "config/.env.production", "id_rsa", "certs/server.pem", "tls.key", ".aws/credentials",
    "service-account-prod.json", ".npmrc", "deploy/kubeconfig"];
  const { root, env, cleanup } = await setup(() => "", async (_home, repo) => {
    for (const name of [...names, ".env.example", "notes.txt", "id_rsa.pub"]) {
      await mkdir(join(repo, name, ".."), { recursive: true });
      await writeFile(join(repo, name), "SECRET=value\n");
    }
  });
  try {
    const snapshot = (await captureWorkspaceSnapshot(root))!;
    assert.deepEqual(treeFiles(root, env, snapshot.commit), [".env.example", "id_rsa.pub", "notes.txt", "tracked.txt"]);
    assert.deepEqual([...snapshot.skippedCredentialFiles].sort(), [...names].sort());
    const uncaptured = (await readUncapturedPaths(root, snapshot.commit)) ?? [];
    for (const name of names) assert.ok(uncaptured.includes(name), `${name} is kept by a restore, never deleted`);
    // Restore and Undo leave every credential file exactly as it is.
    await writeFile(join(root, "tracked.txt"), "changed\n");
    const restored = await restoreWorkspaceSnapshot(root, snapshot.commit, snapshot);
    await restoreWorkspaceSnapshot(root, restored.undo.commit, snapshot);
    for (const name of names) assert.equal(await readFile(join(root, name), "utf8"), "SECRET=value\n", name);
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "changed\n");
  } finally {
    await cleanup();
  }
});

test("credential names and excludes resolution", () => {
  for (const path of [".env", "a/.ENV", ".env.staging", ".netrc", "keys/id_ed25519", ".config/gh/hosts.yml", ".aws/secret.txt", ".ssh/other", "x.p12", ".docker/config.json", "gcloud/application_default_credentials.json"]) {
    assert.equal(looksLikeCredentialFile(path), true, path);
  }
  for (const path of [".env.example", ".env.sample", "environment.ts", "keyboard.ts", "id_rsa.pub", "docker/config.json", "monkey"]) {
    assert.equal(looksLikeCredentialFile(path), false, path);
  }
  const entry = (scope: "global" | "local" | "system", value: string | null) => ({ scope, origin: "file:x", key: "core.excludesfile", value });
  assert.equal(userExcludesFile([entry("global", "~/ignore")], "/h"), "/h/ignore");
  assert.equal(userExcludesFile([entry("global", "/abs/ignore")], "/h"), "/abs/ignore");
  assert.equal(userExcludesFile([entry("global", "/g"), entry("local", "/l")], "/h"), undefined, "the repository's own value already applies");
  assert.equal(userExcludesFile([entry("local", "/l"), entry("global", "/g")], "/h"), "/g");
  assert.equal(userExcludesFile([], "/h"), undefined);
  assert.throws(() => userExcludesFile([entry("global", "~other/ignore")], "/h"));
});
