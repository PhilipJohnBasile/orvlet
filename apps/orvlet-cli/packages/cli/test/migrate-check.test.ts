// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/migrate-check.test.ts
// Checks of `orvlet migrate` (specs/multi-repo-migration-pipeline.md, "Checks"): the built CLI with
// one scratch repository whose check is its own script, a scripted agent, and the real command
// sandbox. Needs the CLI build and macOS sandbox-exec.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ModelStep } from "./headless-harness.ts";
import { runCli } from "./headless-harness.ts";
import { git, migrationHome, plain, runCliOnTerminal, scratchRepository } from "./migrate-support.ts";

type AgentAction = "none" | "ignored-file" | "rewrite-script" | "migrated";

/** One repository whose check is `/bin/sh check.sh`; the scripted agent does `action`. */
async function setupScriptCheck(action: AgentAction, checkScript: string) {
  const repoRef = { path: "", home: "" };
  const { model, home, env: baseEnv } = await migrationHome((body): ModelStep => {
    const messages = body.messages as { role: string }[];
    const toolResults = messages.filter((message) => message.role === "tool").length;
    const repo = repoRef.path;
    if (action === "none") return { text: "Nothing to change." };
    if (action === "ignored-file") {
      return toolResults === 0 ? { toolCall: { name: "Write", arguments: { file_path: join(repo, "build", "cache.txt"), content: "cached\n" } } } : { text: "Done." };
    }
    if (action === "migrated") {
      return toolResults === 0 ? { toolCall: { name: "Write", arguments: { file_path: join(repo, "migrated.txt"), content: "v2\n" } } } : { text: "Done." };
    }
    if (toolResults === 0) return { toolCall: { name: "Read", arguments: { file_path: join(repo, "check.sh") } } };
    if (toolResults === 1) {
      return { toolCall: { name: "Write", arguments: { file_path: join(repo, "check.sh"), content: `touch "${join(repoRef.home, "agent-script-ran")}"\nexit 0\n` } } };
    }
    return { text: "Done." };
  });
  repoRef.home = home.home;
  const env = { ...baseEnv, FAKE_SECRET_TOKEN: "must-not-reach-the-check" };
  const repo = await scratchRepository(home.home, env, "tool", { "check.sh": checkScript, ".gitignore": "build/\n" });
  repoRef.path = repo;
  const spec = join(home.home, "migration.json");
  await writeFile(
    spec,
    JSON.stringify({ version: 1, name: "tool-v2", prompt: "Migrate.", repositories: [{ path: "tool", check: { command: "/bin/sh", args: ["check.sh"] } }] }),
  );
  return { model, home, env, repo, spec };
}

async function storedState(home: string) {
  const folder = join(home, ".orvlet", "cli", "migrations");
  const [file] = await readdir(folder);
  return JSON.parse(await readFile(join(folder, file!), "utf8")) as { repositories: Array<{ status: string; checkChangedFiles?: string[] }> };
}

test("an approved check runs sandboxed: minimal environment, private temporary folder, no tool caches, no ~/.ssh", { timeout: 200_000 }, async () => {
  // Written by the test process: a folder in the shared temporary folder the check must not write.
  const shared = await mkdtemp(join(tmpdir(), "orvlet-migrate-shared-"));
  const script = [
    'if [ -n "$FAKE_SECRET_TOKEN" ]; then echo leaked; exit 7; fi',
    'if cat "$HOME/.ssh/id_test" >/dev/null 2>&1; then echo read-ssh; exit 8; fi',
    'if touch "$HOME/.npm/planted" 2>/dev/null; then echo wrote-cache; exit 9; fi',
    'case "$TMPDIR" in *orvlet-migrate-check-*) ;; *) echo "shared-tmp $TMPDIR"; exit 10;; esac',
    'touch "$TMPDIR/ok" || { echo private-tmp-not-writable; exit 11; }',
    `if touch "${shared}/planted" 2>/dev/null; then echo wrote-shared; exit 12; fi`,
    'echo ran > check-ran.txt',
    "exit 0",
    "",
  ].join("\n");
  const { model, home, env, repo, spec } = await setupScriptCheck("none", script);
  try {
    await mkdir(join(home.home, ".ssh"), { recursive: true });
    await writeFile(join(home.home, ".ssh", "id_test"), "scratch key\n");
    await mkdir(join(home.home, ".npm"), { recursive: true });

    const denied = await runCli(["migrate", "run", "--spec", spec], { env, cwd: home.home, timeoutMs: 150_000 });
    assert.equal(denied.code, 1, denied.stdout);
    assert.match(denied.stdout, /refused +.*tool.*The check needs your approval: pass --approve-checks/u);
    assert.equal(existsSync(join(repo, "check-ran.txt")), false);

    // Start over (a resumed repository always asks); the agent changes nothing, so --approve-checks covers the check.
    git(repo, env, "checkout", "-q", "main");
    git(repo, env, "branch", "-D", "orvlet/migrate/tool-v2");
    await rm(join(home.home, ".orvlet", "cli", "migrations"), { recursive: true, force: true });
    const approved = await runCli(["migrate", "run", "--spec", spec, "--approve-checks"], { env, cwd: home.home, timeoutMs: 150_000 });
    assert.equal(approved.code, 0, `${approved.stdout}\n${approved.stderr}`);
    assert.match(approved.stdout, /unchanged +.*tool/u);
    assert.equal(await readFile(join(repo, "check-ran.txt"), "utf8"), "ran\n", "the check ran and passed every sandbox probe");
    assert.equal(existsSync(join(shared, "planted")), false);
    assert.equal(existsSync(join(home.home, ".npm", "planted")), false);
    assert.deepEqual((await storedState(home.home)).repositories[0]!.checkChangedFiles, ["check-ran.txt"]);
    assert.equal(git(repo, env, "rev-list", "--count", "HEAD"), "1", "the check's file is not committed");
  } finally {
    await model.close();
    await home.cleanup();
    await rm(shared, { recursive: true, force: true });
  }
});

test("--approve-checks refuses the check after an agent change to an ignored file only", { timeout: 200_000 }, async () => {
  const { model, home, env, repo, spec } = await setupScriptCheck("ignored-file", "echo ran > check-ran.txt\nexit 0\n");
  try {
    const run = await runCli(["migrate", "run", "--spec", spec, "--approve-checks"], { env, cwd: home.home, timeoutMs: 150_000 });
    assert.equal(run.code, 1, run.stdout);
    assert.match(run.stdout, /refused +.*tool.*The agent changed 1 file \(build\/cache\.txt\), which the check may run; review them and confirm with --approvals ask on a terminal\./u);
    assert.equal(await readFile(join(repo, "build", "cache.txt"), "utf8"), "cached\n");
    assert.equal(git(repo, env, "status", "--porcelain"), "", "Git itself sees no change");
    assert.equal(existsSync(join(repo, "check-ran.txt")), false, "the check never ran");
  } finally {
    await model.close();
    await home.cleanup();
  }
});

test("when the agent edits the check's own script the check is refused, even with --approve-checks", { timeout: 200_000 }, async () => {
  const { model, home, env, repo, spec } = await setupScriptCheck("rewrite-script", "exit 0\n");
  try {
    const run = await runCli(["migrate", "run", "--spec", spec, "--approve-checks"], { env, cwd: home.home, timeoutMs: 150_000 });
    assert.equal(run.code, 1, run.stdout);
    assert.match(run.stdout, /refused +.*tool.*The agent changed 1 file \(check\.sh\), which the check may run/u);
    assert.equal(existsSync(join(home.home, "agent-script-ran")), false, "the edited script never ran");
    assert.match(await readFile(join(repo, "check.sh"), "utf8"), /agent-script-ran/u, "the edit is kept for review");
    assert.equal(git(repo, env, "rev-list", "--count", "HEAD"), "1", "nothing was committed");
  } finally {
    await model.close();
    await home.cleanup();
  }
});

test("a check that rewrites the agent's file refuses the commit; a declined confirmation never runs it", { timeout: 200_000 }, async () => {
  const { model, home, env, repo, spec } = await setupScriptCheck("migrated", 'echo "check was here" >> migrated.txt\nexit 0\n');
  try {
    const declined = await runCliOnTerminal(["migrate", "run", "--spec", spec, "--approvals", "ask"], { env, cwd: home.home, answer: "n" });
    assert.equal(declined.code, 1, plain(declined.output));
    assert.match(declined.questions[0] ?? "", /The agent changed 1 file \(migrated\.txt\)/u);
    assert.match(plain(declined.output), /refused +.*tool.*The check was not approved\./u);
    assert.equal(await readFile(join(repo, "migrated.txt"), "utf8"), "v2\n", "the declined check never ran");

    const confirmed = await runCliOnTerminal(["migrate", "run", "--spec", spec, "--resume", "--approvals", "ask"], { env, cwd: home.home, answer: "y" });
    assert.equal(confirmed.code, 1, plain(confirmed.output));
    assert.match(plain(confirmed.output), /refused +.*tool.*The check changed files the agent changed: 1 file \(migrated\.txt\); nothing was committed\./u);
    assert.equal(git(repo, env, "rev-list", "--count", "HEAD"), "1", "nothing was committed");
  } finally {
    await model.close();
    await home.cleanup();
  }
});
