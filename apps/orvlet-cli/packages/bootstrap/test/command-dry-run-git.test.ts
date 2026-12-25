// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/command-dry-run-git.test.ts
// specs/command-dry-run.md: a dry run of a worktree or submodule project cannot write the original's
// Git data (a `git commit` in the clone goes to a private copy, the original branch does not move),
// and its temporary files and tool caches are private: the shared temporary folder and the home
// caches stay unwritten, and the private folder is gone afterwards. Real git, real sandbox-exec.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { after, before } from "node:test";
import { dryRunCommandOp } from "../src/orvlet-protocol/command-dry-run.ts";

const skip = process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") ? "needs macOS sandbox-exec" : false;
const run = promisify(execFile);
const git = (cwd: string, ...args: string[]) =>
  run("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "protocol.file.allow=always", ...args]).then(
    ({ stdout }) => stdout.trim(),
  );

let base: string;
let home: string;
let main: string;
let worktree: string;
let superproject: string;
const savedHome = process.env.HOME;
const marker = `orvlet-dry-run-${process.pid}-${Date.now()}`;

before(async () => {
  if (skip) return;
  base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-dry-run-git-")));
  home = join(base, "home");
  await mkdir(join(home, ".cache"), { recursive: true });
  // The sandbox's home tool caches are below this home.
  process.env.HOME = home;
  main = join(base, "main");
  await mkdir(main);
  await writeFile(join(main, "a.txt"), "one\n");
  await git(main, "init", "-q", "-b", "trunk");
  await git(main, "add", ".");
  await git(main, "commit", "-q", "-m", "base");
  worktree = join(base, "wt");
  await git(main, "worktree", "add", "-q", "-b", "feature", worktree);

  const sub = join(base, "sub");
  await mkdir(sub);
  await writeFile(join(sub, "s.txt"), "sub\n");
  await git(sub, "init", "-q", "-b", "trunk");
  await git(sub, "add", ".");
  await git(sub, "commit", "-q", "-m", "sub base");
  superproject = join(base, "super");
  await mkdir(superproject);
  await git(superproject, "init", "-q", "-b", "trunk");
  await git(superproject, "submodule", "add", "-q", sub, "sub");
  await git(superproject, "commit", "-q", "-m", "with submodule");
});

after(async () => {
  process.env.HOME = savedHome;
  if (skip) return;
  await rm(base, { recursive: true, force: true });
  // Only present if a dry run leaked (they are asserted absent).
  await rm(join("/private/tmp", marker), { force: true });
  await rm(join(tmpdir(), marker), { force: true });
});

const COMMAND = [
  'echo two >> a.txt 2>/dev/null; echo two >> s.txt 2>/dev/null',
  'git -c user.name=t -c user.email=t@example.invalid commit -q -am "dry run" && echo committed || echo commit-failed',
  `echo x > "$TMPDIR/${marker}" && echo tmp-written`,
  `(echo x > /private/tmp/${marker}) 2>/dev/null && echo shared-tmp-written || echo shared-tmp-denied`,
  `(echo x > "$HOME/.cache/${marker}") 2>/dev/null && echo cache-written || echo cache-denied`,
  'echo "tmpdir=$TMPDIR"',
].join("; ");

async function dryRun(project: string) {
  return dryRunCommandOp({} as never, { workspace: { workspacePath: project, workspaceKey: project }, command: COMMAND });
}

test("a worktree project: the commit goes to a private copy and the original branch does not move", { skip, timeout: 120_000 }, async () => {
  const before = await git(main, "rev-parse", "feature");
  const trunk = await git(main, "rev-parse", "trunk");
  const result = await dryRun(worktree);
  assert.equal(result.ok, true, JSON.stringify(result));
  const out = result.ok ? result.stdout : "";
  assert.match(out, /committed/u, out);
  assert.match(out, /tmp-written/u);
  assert.match(out, /shared-tmp-denied/u);
  assert.match(out, /cache-denied/u);
  assert.equal(await git(main, "rev-parse", "feature"), before, "the original branch did not move");
  assert.equal(await git(main, "rev-parse", "trunk"), trunk);
  assert.equal(await git(worktree, "status", "--porcelain"), "", "the original worktree is unchanged");
  assert.deepEqual(
    result.ok ? result.changes.map((change) => [change.path, change.status]) : [],
    [
      ["a.txt", "modified"],
      ["s.txt", "added"],
    ],
    "the rewritten .git pointer is not reported as a change",
  );
  // The private temporary folder was inside the scratch folder, which is gone.
  const tmpdirLine = /tmpdir=(\S+)/u.exec(out)?.[1] ?? "";
  assert.ok(tmpdirLine.includes("orvlet-dry-run-"), tmpdirLine);
  assert.equal(existsSync(tmpdirLine), false, "the private temporary folder was removed");
  assert.equal(existsSync(join("/private/tmp", marker)), false);
  assert.deepEqual(await readdir(join(home, ".cache")), []);
});

test("a submodule project: the commit goes to a private copy of the submodule's Git folder", { skip, timeout: 120_000 }, async () => {
  const project = join(superproject, "sub");
  const modules = join(superproject, ".git", "modules", "sub");
  const before = await git(project, "rev-parse", "HEAD");
  const result = await dryRun(project);
  assert.equal(result.ok, true, JSON.stringify(result));
  const out = result.ok ? result.stdout : "";
  assert.match(out, /committed/u, out);
  assert.equal(await git(project, "rev-parse", "HEAD"), before, "the submodule's branch did not move");
  assert.equal(await run("git", ["--git-dir", modules, "rev-parse", "HEAD"]).then(({ stdout }) => stdout.trim()), before);
  assert.equal(await git(project, "status", "--porcelain"), "");
});
