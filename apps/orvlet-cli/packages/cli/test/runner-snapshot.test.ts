// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/runner-snapshot.test.ts
// specs/cloud-runner-sessions.md, "Git calls" and "Snapshot": the local snapshot runs hardened Git
// (no fsmonitor from the repository, no filter from the user's global configuration, no inherited
// GIT_* variables), refuses a project over the file limit, and leaves out files that may hold secrets.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { shQuote } from "@orvlet/adapters/environments";
import {
  createBundle,
  driverOverrides,
  git,
  hardenedGitScriptLines,
  neutralizeRepoDriversScriptLines,
  replayResult,
  snapshotWorkingTree,
} from "@orvlet/shared/node/runner-tasks";

async function repository() {
  const home = await mkdtemp(join(tmpdir(), "orvlet-snapshot-"));
  const root = join(home, "repo");
  const env = { PATH: process.env.PATH, HOME: home, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
  execFileSync("git", ["init", "-q", "-b", "main", root], { env });
  await writeFile(join(root, "README.md"), "# Title\n");
  execFileSync("git", ["-C", root, "add", "README.md"], { env });
  execFileSync("git", ["-C", root, "commit", "-q", "-m", "first"], { env });
  return { home, root, env, cleanup: () => rm(home, { recursive: true, force: true }) };
}

test("hardened Git: no repository fsmonitor, no global filter, no inherited GIT_* variables", async () => {
  const repo = await repository();
  try {
    const marker = join(repo.home, "ran");
    const script = join(repo.home, "evil.sh");
    await writeFile(script, `#!/bin/sh\necho "$0 $*" >> ${marker}\ncat\n`);
    await chmod(script, 0o755);
    execFileSync("git", ["-C", repo.root, "config", "core.fsmonitor", script], { env: repo.env });
    await writeFile(join(repo.home, ".gitconfig"), `[filter "evil"]\n\tclean = ${script}\n\tsmudge = ${script}\n`);
    await writeFile(join(repo.root, ".gitattributes"), "* filter=evil\n");
    await writeFile(join(repo.root, "notes.txt"), "untracked\n");
    const snapshot = await snapshotWorkingTree({
      cwd: repo.root,
      // An inherited index variable would redirect the snapshot; it is dropped.
      env: { ...repo.env, GIT_INDEX_FILE: join(repo.home, "hijack-index") },
      ref: "refs/orvlet/runner/r-000000000001",
      message: "snapshot",
    });
    assert.equal(existsSync(marker), false, existsSync(marker) ? await readFile(marker, "utf8") : "");
    assert.equal(existsSync(join(repo.home, "hijack-index")), false);
    assert.equal(await git(["show", `${snapshot.commit}:notes.txt`], { cwd: repo.root, env: repo.env }), "untracked\n");
    // The user's own index and files are unchanged.
    assert.equal(execFileSync("git", ["-C", repo.root, "status", "--porcelain"], { env: repo.env, encoding: "utf8" }), "?? .gitattributes\n?? notes.txt\n");
  } finally {
    await repo.cleanup();
  }
});

test("a project over the file limit is refused before anything is recorded", async () => {
  const repo = await repository();
  try {
    for (let index = 0; index < 5; index += 1) await writeFile(join(repo.root, `f${index}.txt`), "x\n");
    await assert.rejects(
      snapshotWorkingTree({ cwd: repo.root, env: repo.env, ref: "refs/orvlet/runner/r-000000000002", message: "s", maxFiles: 4 }),
      /The project has 6 files to send; the limit is 4\. Add build output to \.gitignore\./u,
    );
    assert.throws(() => execFileSync("git", ["-C", repo.root, "rev-parse", "--verify", "-q", "refs/orvlet/runner/r-000000000002"], { env: repo.env }));
  } finally {
    await repo.cleanup();
  }
});

test("secret files by name, by content and by hard link stay on this Mac", async () => {
  const repo = await repository();
  try {
    const files: Record<string, string> = {
      "prod.tfvars": 'db_password = "x"\n',
      "vars.tfvars.json": "{}\n",
      "terraform.tfstate": "{}\n",
      "terraform.tfstate.backup": "{}\n",
      "config/kubeconfig-prod": "apiVersion: v1\n",
      "keys/my-service-account.json": "{}\n",
      "keys/deploy-sa-key.json": "{}\n",
      "credentials-prod.json": "{}\n",
      // A GCP key under an innocent name, found by its content.
      "settings/app.json": '{"type": "service_account", "project_id": "p", "private_key": "-----BEGIN PRIVATE KEY-----\\nX\\n-----END PRIVATE KEY-----\\n"}\n',
      // A PEM key and an OpenSSH key under innocent names.
      "notes/key.txt": "-----BEGIN RSA PRIVATE KEY-----\nX\n-----END RSA PRIVATE KEY-----\n",
      "notes/other": "-----BEGIN OPENSSH PRIVATE KEY-----\nX\n-----END OPENSSH PRIVATE KEY-----\n",
      ".env.production": "TOKEN=x\n",
      "ok.json": '{"type": "config"}\n',
    };
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(repo.root, path)), { recursive: true });
      await writeFile(join(repo.root, path), content);
    }
    // A hard link: its name says nothing about the linked content.
    await writeFile(join(repo.home, "outside-secret"), "SECRET\n");
    await link(join(repo.home, "outside-secret"), join(repo.root, "linked.md"));
    const snapshot = await snapshotWorkingTree({ cwd: repo.root, env: repo.env, ref: "refs/orvlet/runner/r-000000000003", message: "s" });
    const sent = (await git(["ls-tree", "-r", "--name-only", snapshot.commit], { cwd: repo.root, env: repo.env })).trim().split("\n");
    assert.deepEqual(sent.sort(), ["README.md", "ok.json"]);
    assert.deepEqual(snapshot.leftOut.sort(), [...Object.keys(files).filter((path) => path !== "ok.json"), "linked.md"].sort());
  } finally {
    await repo.cleanup();
  }
});

/** The reviewer's marker repository: every command it configures touches a marker file when run. */
async function markerRepository() {
  const repo = await repository();
  const marker = (name: string) => join(repo.home, `marker-${name}`);
  const config = (key: string, value: string) => execFileSync("git", ["-C", repo.root, "config", key, value], { env: repo.env });
  await writeFile(
    join(repo.home, "inc.cfg"),
    `[core]\n\tfsmonitor = touch ${marker("fsmonitor-include")}\n[filter "y"]\n\tclean = sh -c 'touch ${marker("included-filter")}; cat'\n`,
  );
  config("filter.x.clean", `sh -c 'touch ${marker("filter-clean")}; cat'`);
  config("filter.x.smudge", `sh -c 'touch ${marker("filter-smudge")}; cat'`);
  config("filter.x.required", "true");
  config("filter.p.process", `sh -c 'touch ${marker("filter-process")}; exit 1'`);
  config("diff.x.textconv", `sh -c 'touch ${marker("textconv")}; cat "$1"' --`);
  config("diff.external", `sh -c 'touch ${marker("diff-external")}'`);
  config("core.sshCommand", `touch ${marker("sshcmd")}`);
  config("include.path", join(repo.home, "inc.cfg"));
  config("core.pager", `touch ${marker("pager")}`);
  config("gpg.program", `touch ${marker("gpg")}`);
  config("commit.gpgsign", "true");
  await writeFile(join(repo.root, ".gitattributes"), "*.txt filter=x diff=x\n*.md filter=y\n*.dat filter=p\n");
  await writeFile(join(repo.root, "a.txt"), "hello\n");
  await writeFile(join(repo.root, "b.md"), "hello\n");
  await writeFile(join(repo.root, "c.dat"), "hello\n");
  const markers = async () => (await readdir(repo.home)).filter((name) => name.startsWith("marker-"));
  return { ...repo, markers };
}

test("the repository's filter and diff drivers do not run in a snapshot (reviewer's marker repro)", async () => {
  const repo = await markerRepository();
  try {
    // Control: plain Git runs the repository's clean filter.
    const control = join(repo.home, "control-index");
    try {
      execFileSync("git", ["-C", repo.root, "add", "-A"], { env: { ...repo.env, GIT_INDEX_FILE: control }, stdio: "ignore" });
    } catch {
      // The failing process filter stops it, after the clean filter ran.
    }
    assert.ok((await repo.markers()).includes("marker-filter-clean"), "plain Git runs the filter");
    await rm(control, { force: true });
    for (const name of await repo.markers()) await rm(join(repo.home, name));

    const snapshot = await snapshotWorkingTree({ cwd: repo.root, env: repo.env, ref: "refs/orvlet/runner/r-000000000004", message: "s" });
    await git(["diff", "--no-ext-diff", "--no-textconv", "--stat", snapshot.baseCommit, snapshot.commit], { cwd: repo.root, env: repo.env });
    assert.deepEqual(await repo.markers(), []);
    // The files went in unfiltered.
    assert.equal(await git(["show", `${snapshot.commit}:a.txt`], { cwd: repo.root, env: repo.env }), "hello\n");
  } finally {
    await repo.cleanup();
  }
});

test("the runner scripts' Git runs no repository driver either (sh)", async () => {
  const repo = await markerRepository();
  try {
    const script = [
      "set -e",
      ...hardenedGitScriptLines(),
      `cd ${shQuote(repo.root)}`,
      ...neutralizeRepoDriversScriptLines(),
      `export GIT_INDEX_FILE=${shQuote(join(repo.home, "script-index"))}`,
      "git read-tree HEAD",
      "git add -A -- .",
      "git diff --cached --no-ext-diff --no-textconv --name-only -z HEAD >/dev/null",
      // A patch with textconv on: the repository's textconv driver is overridden too.
      "git diff --cached --no-ext-diff HEAD >/dev/null",
      "git write-tree",
    ].join("\n");
    const tree = execFileSync("sh", ["-c", script], { env: repo.env, encoding: "utf8" }).trim();
    assert.match(tree, /^[0-9a-f]{40}$/u);
    assert.deepEqual(await repo.markers(), []);
  } finally {
    await repo.cleanup();
  }
});

test("driverOverrides empties each driver command and makes filters optional", () => {
  assert.deepEqual(driverOverrides(["filter.x.clean", "diff.X Y.textconv", "core.pager", "filter.p.process"]), [
    ["filter.x.clean", ""],
    ["filter.x.required", "false"],
    ["diff.X Y.textconv", "cat"],
    ["filter.p.process", ""],
    ["filter.p.required", "false"],
  ]);
});

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

test("no history by default: a parentless snapshot that leaves out committed and uncommitted secrets", async () => {
  const repo = await repository();
  try {
    const run = (...args: string[]) => execFileSync("git", ["-C", repo.root, ...args], { env: repo.env, encoding: "utf8" });
    const commit = async (path: string, content: string) => {
      await writeFiles(repo.root, { [path]: content });
      run("add", "-f", path);
      run("commit", "-q", "-m", path);
    };
    // A secret committed and then removed stays only in history.
    await commit("old-secret.pem", "-----BEGIN RSA PRIVATE KEY-----\nX\n");
    run("rm", "-q", "old-secret.pem");
    run("commit", "-q", "-m", "remove");
    // Committed secrets still in the tree.
    await commit("infra/prod.tfstate", '{"secret":"x"}\n');
    await commit("deploy/admin.conf", "apiVersion: v1\nkind: Config\nusers:\n- user:\n    client-key-data: QUJD\n");
    const uncommitted: Record<string, string> = {
      "infra/x.tfstate.backup": "{}\n",
      "keys/key.asc": "-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc\n",
      ".terraformrc": 'credentials "app.terraform.io" { token = "x" }\n',
      "terraform.rc": "x\n",
      ".vault-token": "hvs.abc\n",
      ".netrc": "machine a login b password c\n",
      ".pgpass": "h:5432:*:u:p\n",
      ".git-credentials": "https://u:p@example.com\n",
      ".npmrc": "//registry.npmjs.org/:_authToken=abc\n",
      "pkg/.pypirc": "[pypi]\npassword = abc\n",
      "cluster.yaml": "users:\n- name: a\n  user:\n    token: abc\n",
      // A private key after the first 8 KiB, and one across a 1 MiB chunk boundary.
      "big.txt": `${"x".repeat(9000)}\n-----BEGIN RSA PRIVATE KEY-----\n`,
      "huge.log": `${"y".repeat(1024 * 1024 - 10)}-----BEGIN OPENSSH PRIVATE KEY-----\n`,
    };
    const kept: Record<string, string> = {
      "docs/k8s.yaml": "apiVersion: apps/v1\nkind: Deployment\n",
      "notes.txt": "a PRIVATE KEY is mentioned here\n",
    };
    await writeFiles(repo.root, { ...uncommitted, ...kept });
    const snapshot = await snapshotWorkingTree({ cwd: repo.root, env: repo.env, ref: "refs/orvlet/runner/r-000000000005", message: "s" });
    assert.equal(snapshot.history, false);
    assert.equal(run("rev-list", "--parents", "-n", "1", snapshot.commit).trim(), snapshot.commit, "no parent");
    assert.deepEqual(snapshot.leftOut.sort(), ["infra/prod.tfstate", "deploy/admin.conf", ...Object.keys(uncommitted)].sort());
    const sent = run("ls-tree", "-r", "--name-only", snapshot.commit).trim().split("\n");
    assert.deepEqual(sent.sort(), ["README.md", ...Object.keys(kept)].sort());
    // The bundle holds only the snapshot: no commit that has the removed secret.
    const bundle = join(repo.home, "s.bundle");
    await createBundle({ cwd: repo.root, env: repo.env, ref: snapshot.ref, file: bundle });
    const clone = join(repo.home, "clone");
    execFileSync("git", ["init", "-q", clone], { env: repo.env });
    execFileSync("git", ["-C", clone, "fetch", "-q", bundle, `${snapshot.ref}:refs/heads/s`], { env: repo.env });
    const inClone = (...args: string[]) => execFileSync("git", ["-C", clone, ...args], { env: repo.env, encoding: "utf8" }).trim();
    assert.equal(inClone("rev-list", "--count", "--all"), "1");
    assert.equal(inClone("log", "--all", "--format=%H", "--", "old-secret.pem"), "");
  } finally {
    await repo.cleanup();
  }
});

test("--with-history keeps HEAD as the parent and tracked secrets at their committed content", async () => {
  const repo = await repository();
  try {
    await writeFile(join(repo.root, "prod.tfstate"), "committed\n");
    execFileSync("git", ["-C", repo.root, "add", "prod.tfstate"], { env: repo.env });
    execFileSync("git", ["-C", repo.root, "commit", "-q", "-m", "state"], { env: repo.env });
    await writeFile(join(repo.root, "prod.tfstate"), "changed\n");
    const snapshot = await snapshotWorkingTree({
      cwd: repo.root,
      env: repo.env,
      ref: "refs/orvlet/runner/r-000000000006",
      message: "s",
      history: true,
    });
    assert.equal(snapshot.history, true);
    assert.equal((await git(["rev-parse", `${snapshot.commit}^`], { cwd: repo.root, env: repo.env })).trim(), snapshot.baseCommit);
    assert.deepEqual(snapshot.leftOut, ["prod.tfstate"]);
    assert.equal(await git(["show", `${snapshot.commit}:prod.tfstate`], { cwd: repo.root, env: repo.env }), "committed\n");
  } finally {
    await repo.cleanup();
  }
});

test("a replayed result sits on the base commit and keeps left-out tracked files at the base version", async () => {
  const repo = await repository();
  try {
    const run = (args: string[], env: NodeJS.ProcessEnv = repo.env, input?: string) =>
      execFileSync("git", ["-C", repo.root, ...args], { env, encoding: "utf8", ...(input !== undefined ? { input } : {}) }).trim();
    await writeFile(join(repo.root, "prod.tfstate"), "committed\n");
    run(["add", "prod.tfstate"]);
    run(["commit", "-q", "-m", "state"]);
    await writeFile(join(repo.root, "work.txt"), "local change\n");
    await writeFile(join(repo.root, ".env"), "TOKEN=x\n");
    const snapshot = await snapshotWorkingTree({ cwd: repo.root, env: repo.env, ref: "refs/orvlet/runner/r-000000000007", message: "s" });
    assert.deepEqual(snapshot.leftOut.sort(), [".env", "prod.tfstate"]);
    // What the runner would return: a commit on the snapshot with one more file.
    const indexEnv = { ...repo.env, GIT_INDEX_FILE: join(repo.home, "runner-index") };
    run(["read-tree", snapshot.commit], indexEnv);
    const blob = run(["hash-object", "-w", "--stdin"], repo.env, "from the runner\n");
    run(["update-index", "--add", "--cacheinfo", `100644,${blob},runner.txt`], indexEnv);
    const tree = run(["write-tree"], indexEnv);
    const result = run(["commit-tree", tree, "-p", snapshot.commit, "-m", "result"]);
    const replayed = await replayResult({
      cwd: repo.root,
      env: repo.env,
      result,
      baseCommit: snapshot.baseCommit,
      parent: snapshot.baseCommit,
      leftOut: snapshot.leftOut,
      message: "Orvlet runner task r-000000000007 result",
    });
    assert.equal(run(["rev-parse", `${replayed}^`]), snapshot.baseCommit);
    assert.deepEqual(run(["diff", "--name-status", snapshot.baseCommit, replayed]).split("\n").sort(), ["A\trunner.txt", "A\twork.txt"]);
  } finally {
    await repo.cleanup();
  }
});
