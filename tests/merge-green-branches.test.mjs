// specs/green-branch-merging.md: only lint-clean agent branches merge; red, conflicting and oversized
// branches get an inbox note and the base stays green.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const SCRIPT = new URL("../scripts/merge-green-branches.mjs", import.meta.url).pathname;

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

async function file(cwd, path, content) {
  await mkdir(join(cwd, path, ".."), { recursive: true });
  await writeFile(join(cwd, path), content);
}

async function commit(cwd, message) {
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", message, "--no-gpg-sign"]);
}

async function repo() {
  const cwd = await mkdtemp(join(tmpdir(), "merge-green-"));
  git(cwd, ["init", "-q", "-b", "main"]);
  git(cwd, ["config", "user.email", "fixture@example.invalid"]);
  git(cwd, ["config", "user.name", "Fixture"]);
  await file(cwd, "README.md", "base\n");
  await file(cwd, "package.json", JSON.stringify({ name: "fixture", private: true }));
  await file(cwd, "scripts/lint.mjs", `import { readFileSync } from "node:fs";
let bad = false;
for (const path of process.argv.slice(2)) {
  if (readFileSync(path, "utf8").includes("LINT_FAIL")) { console.error("lint: " + path); bad = true; }
}
process.exitCode = bad ? 1 : 0;
`);
  await file(cwd, "scripts/gate.mjs", `process.exitCode = process.env.GATE_FAIL === "1" ? 1 : 0;\n`);
  await commit(cwd, "base");
  return cwd;
}

async function branch(cwd, name, mutate) {
  git(cwd, ["checkout", "-q", "-b", name, "main"]);
  await mutate();
  await commit(cwd, name);
  git(cwd, ["checkout", "-q", "main"]);
}

function run(cwd, extraEnv = {}) {
  return execFileSync(process.execPath, [SCRIPT,
    "--repo", cwd, "--base", "main", "--prefix", "agent/", "--inbox", join(cwd, "inbox"),
    "--lint-command", "node scripts/lint.mjs", "--gate", "node scripts/gate.mjs",
  ], { cwd, encoding: "utf8", env: { ...process.env, ...extraEnv } });
}

test("a green branch merges; a lint-red branch and a conflicting branch do not, with notes", async () => {
  const cwd = await repo();
  await branch(cwd, "agent/a-green", async () => {
    await file(cwd, "README.md", "green\n");
    await file(cwd, "src/green.ts", "export const green = 1;\n");
  });
  await branch(cwd, "agent/b-lint-red", async () => {
    await file(cwd, "src/red.ts", "LINT_FAIL\n");
  });
  await branch(cwd, "agent/c-conflict", async () => {
    await file(cwd, "README.md", "conflict\n");
    await file(cwd, "src/conflict.ts", "export const conflict = 1;\n");
  });
  const output = run(cwd);
  assert.match(output, /merged agent\/a-green/u);
  assert.match(output, /RED-LINT agent\/b-lint-red/u);
  assert.match(output, /CONFLICT agent\/c-conflict/u);
  assert.match(output, /merge-green: merged=1 skipped=2 base=[a-f0-9]+ result=green/u);
  assert.equal(await readFile(join(cwd, "README.md"), "utf8"), "green\n");
  assert.equal(git(cwd, ["show", "main:src/green.ts"]), "export const green = 1;");
  assert.throws(() => git(cwd, ["show", "main:src/red.ts"]));
  assert.throws(() => git(cwd, ["show", "main:src/conflict.ts"]));
  assert.match(await readFile(join(cwd, "inbox/RED-agent-b-lint-red.md"), "utf8"), /changed files fail lint/u);
  assert.match(await readFile(join(cwd, "inbox/RED-agent-c-conflict.md"), "utf8"), /conflicts with the base/u);
});

test("a failing full gate rolls every merge back and notes each merged branch", async () => {
  const cwd = await repo();
  await branch(cwd, "agent/d-green", async () => {
    await file(cwd, "src/d.ts", "export const d = 1;\n");
  });
  const before = git(cwd, ["rev-parse", "main"]);
  assert.throws(() => run(cwd, { GATE_FAIL: "1" }));
  assert.equal(git(cwd, ["rev-parse", "main"]), before);
  assert.throws(() => git(cwd, ["show", "main:src/d.ts"]));
  const note = await readFile(join(cwd, "inbox/RED-agent-d-green.md"), "utf8");
  assert.match(note, /full gates fail on the combined result/u);
  assert.match(note, /node scripts\/gate\.mjs/u);
  assert.equal(git(cwd, ["rev-list", "--count", "main"]).trim(), "1");
});

test("a branch with a large blob is skipped before merging and never enters the base", async () => {
  const cwd = await repo();
  await branch(cwd, "agent/e-large", async () => {
    await file(cwd, "assets/weights.bin", "x".repeat(4096));
  });
  const before = git(cwd, ["rev-parse", "main"]);
  const output = execFileSync(process.execPath, [SCRIPT,
    "--repo", cwd, "--base", "main", "--prefix", "agent/", "--inbox", join(cwd, "inbox"),
    "--lint-command", "node scripts/lint.mjs", "--gate", "node scripts/gate.mjs", "--max-blob-bytes", "1024",
  ], { cwd, encoding: "utf8" });
  assert.match(output, /SKIP-BIG agent\/e-large/u);
  assert.match(output, /result=noop/u);
  assert.equal(git(cwd, ["rev-parse", "main"]), before);
  assert.match(await readFile(join(cwd, "inbox/RED-agent-e-large.md"), "utf8"), /large blob/u);
});

test("a dirty checkout is refused before any merge", async () => {
  const cwd = await repo();
  await branch(cwd, "agent/f-green", async () => {
    await file(cwd, "src/f.ts", "export const f = 1;\n");
  });
  await writeFile(join(cwd, "README.md"), "uncommitted\n");
  const before = git(cwd, ["rev-parse", "main"]);
  assert.throws(() => run(cwd), /refusing to merge in a dirty checkout/u);
  assert.equal(git(cwd, ["rev-parse", "main"]), before);
});

test("dry run lists candidates without changing a ref", async () => {
  const cwd = await repo();
  await branch(cwd, "agent/g-green", async () => {
    await file(cwd, "src/g.ts", "export const g = 1;\n");
  });
  const before = git(cwd, ["rev-parse", "main"]);
  const output = execFileSync(process.execPath, [SCRIPT,
    "--repo", cwd, "--base", "main", "--prefix", "agent/", "--inbox", join(cwd, "inbox"), "--dry-run",
  ], { cwd, encoding: "utf8" });
  assert.match(output, /candidates=agent\/g-green/u);
  assert.equal(git(cwd, ["rev-parse", "main"]), before);
});

test("refuses when the named base is not the checked-out branch", async () => {
  const cwd = await repo();
  await branch(cwd, "agent/h-green", async () => {
    await file(cwd, "src/h.ts", "export const h = 1;\n");
  });
  git(cwd, ["checkout", "-q", "agent/h-green"]);
  const mainHead = git(cwd, ["rev-parse", "main"]);
  const branchHead = git(cwd, ["rev-parse", "agent/h-green"]);
  assert.throws(() => run(cwd), /check out the base branch first/u);
  assert.equal(git(cwd, ["rev-parse", "main"]), mainHead);
  assert.equal(git(cwd, ["rev-parse", "agent/h-green"]), branchHead);
});
