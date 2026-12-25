// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/migrate-command.test.ts
// `orvlet migrate` (specs/multi-repo-migration-pipeline.md): the built CLI against scratch Git
// repositories in a scratch home and a scripted OpenAI-compatible model on 127.0.0.1. Needs the CLI
// build. Checks after an agent change need a terminal confirmation, so those runs go through a
// pseudo-terminal (migrate-support.ts). The check tests themselves are in migrate-check.test.ts.
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runCli } from "./headless-harness.ts";
import { git, migrationHome, plain, plantHook, runCliOnTerminal, scratchRepository, writeFileResponder } from "./migrate-support.ts";

async function setup(content: (name: string) => string, checkWrites = false) {
  const repos: Record<string, string> = {};
  const { model, home, env } = await migrationHome(writeFileResponder(repos, "migrated.txt", content));
  for (const name of ["logger", "service-a"]) {
    repos[name] = await scratchRepository(home.home, env, name, { "README.md": `# ${name}\n` });
    await plantHook(repos[name]!, join(home.home, `hook-ran-${name}`));
  }
  // The check passes when migrated.txt contains the needle; it may also leave a log in the repository.
  const check = (needle: string) => ({
    command: process.execPath,
    args: ["-e", `${checkWrites ? "require('fs').writeFileSync('check-output.log','ran');" : ""}process.exit(require('fs').readFileSync('migrated.txt','utf8').includes(${JSON.stringify(needle)})?0:1)`],
  });
  const spec = join(home.home, "migration.json");
  await writeFile(
    spec,
    JSON.stringify({
      version: 1,
      name: "logger-v2",
      prompt: "Switch to logger v2.",
      repositories: [
        { path: "logger", check: check("v2") },
        { path: "service-a", prompt: "Also note the service.", check: check("service") },
      ],
    }),
  );
  return { model, home, env, repos, spec };
}

async function state(home: string) {
  const folder = join(home, ".orvlet", "cli", "migrations");
  const files = await readdir(folder);
  return JSON.parse(await readFile(join(folder, files[0]!), "utf8")) as {
    repositories: Array<{ status: string; changedFiles?: string[]; checkChangedFiles?: string[]; error?: string }>;
  };
}

test("two repositories are migrated in order, each check confirmed on the terminal, committed without hooks", { timeout: 200_000 }, async () => {
  const { model, home, env, repos, spec } = await setup((name) => `logger v2 for ${name} service\n`, true);
  try {
    const run = await runCliOnTerminal(["migrate", "run", "--spec", spec, "--approvals", "ask"], { env, cwd: home.home, answer: "y" });
    assert.equal(run.code, 0, plain(run.output));
    // One confirmation per repository, naming the agent's change.
    assert.equal(run.questions.length, 2, plain(run.output));
    for (const question of run.questions) {
      assert.match(question, /The agent changed 1 file \(migrated\.txt\), which the check may run; review them and confirm\./u);
    }
    for (const name of ["logger", "service-a"]) {
      const repo = repos[name]!;
      assert.equal(git(repo, env, "branch", "--show-current"), "orvlet/migrate/logger-v2");
      assert.equal(git(repo, env, "log", "-1", "--format=%s"), "logger-v2: automated migration");
      assert.equal(git(repo, env, "show", "--name-only", "--format=", "HEAD"), "migrated.txt", "only the agent's change is committed");
      // The check's own file stays in the working tree, uncommitted.
      assert.equal(git(repo, env, "status", "--porcelain"), "?? check-output.log");
      assert.equal(await readFile(join(repo, "migrated.txt"), "utf8"), `logger v2 for ${name} service\n`);
      assert.equal(existsSync(join(home.home, `hook-ran-${name}`)), false, "the repository's hook never runs");
    }
    assert.match(plain(run.output), /The check changed 1 file \(check-output\.log\), left uncommitted\./u);
    // The downstream prompt names the upstream commit and its changed file.
    const upstreamCommit = git(repos.logger!, env, "rev-parse", "HEAD").slice(0, 12);
    const downstream = JSON.stringify(model.turnRequests.find((body) => JSON.stringify(body).includes('repository \\"service-a\\"')));
    assert.match(downstream, new RegExp(`logger: commit ${upstreamCommit}, changed migrated\\.txt`, "u"));
    assert.match(downstream, /Also note the service\./u);
    const stored = await state(home.home);
    assert.deepEqual(stored.repositories.map((entry) => entry.status), ["committed", "committed"]);
    assert.deepEqual(stored.repositories[0]!.checkChangedFiles, ["check-output.log"]);
    const status = await runCli(["migrate", "status", "--spec", spec], { env, cwd: home.home });
    assert.match(status.stdout, /committed +.*logger/u);
  } finally {
    await model.close();
    await home.cleanup();
  }
});

test("a failing check stops the pipeline before the next repository; --resume finishes after a fix", { timeout: 240_000 }, async () => {
  // The first agent writes text without "service", so service-a's check fails.
  let content = (name: string) => (name === "service-a" ? "logger v2\n" : "logger v2 for logger\n");
  const { model, home, env, repos, spec } = await setup((name) => content(name));
  try {
    const run = await runCliOnTerminal(["migrate", "run", "--spec", spec, "--approvals", "ask"], { env, cwd: home.home, answer: "y" });
    assert.equal(run.code, 1, plain(run.output));
    assert.match(plain(run.output), /committed +.*logger/u);
    assert.match(plain(run.output), /failed +.*service-a.*The check exited with 1\./u);
    // The failed repository keeps its branch and working tree for inspection.
    assert.equal(git(repos["service-a"]!, env, "branch", "--show-current"), "orvlet/migrate/logger-v2");
    assert.match(git(repos["service-a"]!, env, "status", "--porcelain"), /migrated\.txt/u);

    const again = await runCli(["migrate", "run", "--spec", spec], { env, cwd: home.home });
    assert.equal(again.code, 1);
    assert.match(again.stderr, /pass --resume/u);

    // Resumed without a terminal, --approve-checks does not cover the earlier attempt's changes.
    content = () => "logger v2 for the service\n";
    const unconfirmed = await runCli(["migrate", "run", "--spec", spec, "--resume", "--approve-checks"], { env, cwd: home.home, timeoutMs: 150_000 });
    assert.equal(unconfirmed.code, 1, unconfirmed.stdout);
    assert.match(unconfirmed.stdout, /refused +.*service-a.*The agent changed this repository \(in an earlier attempt/u);

    const resumed = await runCliOnTerminal(["migrate", "run", "--spec", spec, "--resume", "--approvals", "ask"], { env, cwd: home.home, answer: "y" });
    assert.equal(resumed.code, 0, plain(resumed.output));
    assert.match(resumed.questions[0] ?? "", /earlier attempt/u);
    assert.equal(git(repos["service-a"]!, env, "log", "-1", "--format=%s"), "logger-v2: automated migration");
    assert.equal(git(repos.logger!, env, "rev-list", "--count", "HEAD"), "2", "the finished repository is not migrated twice");
  } finally {
    await model.close();
    await home.cleanup();
  }
});

test("a repository with uncommitted changes is refused before anything changes; bad specs are usage errors", { timeout: 120_000 }, async () => {
  const { model, home, env, repos, spec } = await setup(() => "logger v2 service\n");
  try {
    await writeFile(join(repos.logger!, "dirty.txt"), "work in progress\n");
    const run = await runCli(["migrate", "run", "--spec", spec], { env, cwd: home.home });
    assert.equal(run.code, 1);
    assert.match(run.stdout, /refused +.*logger.*has uncommitted changes/u);
    assert.equal(git(repos.logger!, env, "branch", "--show-current"), "main");
    assert.equal(model.turnRequests.length, 0, "no agent turn ran");

    const bad = join(home.home, "bad.json");
    await writeFile(bad, JSON.stringify({ version: 1, name: "Bad Name", prompt: "x", repositories: [{ path: "logger" }] }));
    const invalid = await runCli(["migrate", "run", "--spec", bad], { env, cwd: home.home });
    assert.equal(invalid.code, 2);
    assert.match(invalid.stderr, /name must be lowercase/u);
    const notRepo = join(home.home, "not-repo.json");
    await mkdir(join(home.home, "plain"), { recursive: true });
    await writeFile(notRepo, JSON.stringify({ version: 1, name: "x", prompt: "x", repositories: [{ path: "plain" }] }));
    const refused = await runCli(["migrate", "run", "--spec", notRepo], { env, cwd: home.home });
    assert.equal(refused.code, 2);
    assert.match(refused.stderr, /is not a Git repository/u);
  } finally {
    await model.close();
    await home.cleanup();
  }
});
