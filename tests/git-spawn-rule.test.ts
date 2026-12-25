// The `git-spawn` architecture rule (specs/git-hardening.md, "Enforcement").
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
// @ts-expect-error -- plain ESM script without type declarations
import { findGitSpawns, gitSpawnViolations } from "../scripts/architecture/git-spawn-rule.mjs";

test("finds every form of a Git spawn the audit listed", () => {
  const cases = [
    `execFile("git", ["status"], cb);`,
    `await execFileAsync("git", args, { cwd });`,
    `const GIT_COMMAND = "git";\nawait execFile(GIT_COMMAND, args);`,
    `spawn('git', ["ls-files"]);`,
    `port.run({ command: { mode: "argv", file: "git", args } });`,
    `const gitBinary = process.env.ORVLET_GIT_BINARY?.trim() || "git";`,
    `const child = spawn(gitBinary, buildCloneArgs(url));`,
    `execFileSync(\`git\`, ["rev-parse"]);`,
    `exec("git status --porcelain", cb);`,
    "execSync(`git -C ${dir} log -1`);",
    `spawn("sh", ["-c", "cd repo && git status"]);`,
    `execFile("/bin/bash", ["-lc", "git fetch"], cb);`,
    `execFile("/usr/bin/git", ["status"]);`,
    `const GIT = "/usr/local/bin/git";\nspawn(GIT, ["log"]);`,
    `exec("cd repo && git status", cb);`,
    `execSync("true; /usr/bin/git fetch");`,
    `exec("env GIT_DIR=x git log");`,
    `spawn("env", ["-i", "git", "status"]);`,
    `execFile("/usr/bin/env", ["git", "status"]);`,
    `spawn("dash", ["-c", "git gc"]);`,
    `spawn("/bin/zsh", ["-ec", "echo; git status"]);`,
    `const tool = process.env.TOOL ?? "git";\nexecFile(tool, ["log"]);`,
    `let bin: string = options.bin || "/usr/bin/git";\nspawn(bin, args);`,
    "import { spawn } from \"node:child_process\";\nconst argv = [\"git\", \"status\"];\nspawn(argv[0], argv.slice(1));",
    "execSync(`${dir}/git status`);",
  ];
  for (const source of cases) assert.ok(findGitSpawns(source).length > 0, source);
});

test("does not flag the hardened helper's call shapes or unrelated strings", () => {
  const cases = [
    `const prepared = await prepareHardenedGit(cwd, args, { trust: "read" });\nport.run({ command: { mode: "argv", file: prepared.file, args: prepared.args } });`,
    `await runHardenedGit(cwd, ["status"], { trust: "read" });`,
    `const child = spawn(launch.file, launch.args, { cwd });`,
    `// execFile("git", ...) in a comment`,
    `const kind = "git"; if (source === "git") return;`,
    `spawn("gh", ["pr", "view"]);`,
    `exec("digit counter");`,
    `spawn("sh", ["-c", "echo gitignore"]);`,
  ];
  for (const source of cases) assert.deepEqual(findGitSpawns(source), [], source);
});

test("fails a package file outside the helper and accepts a listed exception with a reason", async () => {
  const root = await mkdtemp(join(tmpdir(), "git-spawn-rule-"));
  try {
    await mkdir(join(root, "packages", "demo", "src"), { recursive: true });
    await writeFile(join(root, "packages", "demo", "src", "bad.ts"), `import { execFile } from "node:child_process";\nexecFile("git", ["status"]);\n`);
    const violation = (item: Record<string, unknown>) => item;
    const found = await gitSpawnViolations({ cwd: root, policy: { gitSpawn: { helper: [], exceptions: [] } }, violation });
    assert.equal(found.length, 1);
    assert.equal(found[0].rule, "git-spawn");
    const allowed = await gitSpawnViolations({
      cwd: root,
      policy: { gitSpawn: { helper: [], exceptions: [{ path: "packages/demo/src/bad.ts", reason: "test fixture" }] } },
      violation,
    });
    assert.deepEqual(allowed, []);
    await assert.rejects(
      gitSpawnViolations({ cwd: root, policy: { gitSpawn: { exceptions: [{ path: "packages/demo/src/bad.ts", reason: " " }] } }, violation }),
      /need a path and a reason/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
