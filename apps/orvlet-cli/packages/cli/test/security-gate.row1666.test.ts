// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/security-gate.row1666.test.ts
// (needs the built CLI bundle apps/orvlet-cli/packages/cli/dist/orvlet.cjs)
// `orvlet security scan` and `orvlet security hook` (specs/security-gate.md; ledger row 1666): the
// built CLI on real scratch Git repositories in an isolated home, a real `git commit` through the
// installed hook, and `--review` against a scripted model on 127.0.0.1.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { isSecurityGateSarif } from "@orvlet/core";
import { renderSecurityHook } from "../src/security/security-hook.ts";
import { parseSecurityScanArgs } from "../src/security/security-scan-command.ts";
import { CLI_BUNDLE, createIsolatedHome, runCli, startFakeModel, type IsolatedHome } from "./headless-harness.ts";

const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
// A fake key of the shape the AWS rule matches; it is not a credential.
const SEEDED_SECRET = `const awsKey = "AKIA${"Q".repeat(4)}7EXAMPLE2ZZQ";\n`;

async function home(modelPort?: number, modelProperties?: Record<string, unknown>): Promise<IsolatedHome> {
  const created = await createIsolatedHome(modelPort, modelProperties);
  cleanups.push(created.cleanup);
  return created;
}

function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: { ...env, ...GIT_ENV }, encoding: "utf8" });
}

async function repo(isolated: IsolatedHome): Promise<string> {
  const root = isolated.workspace;
  git(root, isolated.env, "init", "-q", "-b", "main");
  await writeFile(join(root, "app.ts"), "export const ok = 1;\n");
  git(root, isolated.env, "add", ".");
  git(root, isolated.env, "commit", "-q", "-m", "initial");
  return root;
}

async function cli(isolated: IsolatedHome, cwd: string, ...args: string[]) {
  return await runCli(args, { cwd, env: { ...isolated.env, ...GIT_ENV }, timeoutMs: 120_000 });
}

test("the CLI bundle exists", async () => {
  await stat(CLI_BUNDLE);
});

test("arguments: one source, thresholds, caps need --review, --tree refused with --review", () => {
  assert.equal(parseSecurityScanArgs([]).source.kind, "staged");
  assert.equal(parseSecurityScanArgs(["--fail-on", "medium"]).failOn, "medium");
  assert.throws(() => parseSecurityScanArgs(["--staged", "--tree"]), /Choose one/u);
  assert.throws(() => parseSecurityScanArgs(["--fail-on", "critical"]), /--fail-on/u);
  assert.throws(() => parseSecurityScanArgs(["--max-cost", "1"]), /need --review/u);
  assert.throws(() => parseSecurityScanArgs(["--tree", "--review"]), /needs a set of changes/u);
  assert.throws(() => parseSecurityScanArgs(["--base=--evil"]), /Not a usable Git ref/u);
});

test("staged scan reads the staged blob, a staged .env is a high finding by name, exit codes follow --fail-on", async () => {
  const isolated = await home();
  const root = await repo(isolated);
  await writeFile(join(root, "app.ts"), `export const ok = 1;\n${SEEDED_SECRET}`);
  git(root, isolated.env, "add", "app.ts");
  // The working file no longer has the secret; the staged blob still does.
  await writeFile(join(root, "app.ts"), "export const ok = 1;\n");
  await writeFile(join(root, ".env"), "API_TOKEN=abcdefghijklmnop\n");
  git(root, isolated.env, "add", ".env");
  await writeFile(join(root, "query.py"), 'cursor.execute("SELECT * FROM users WHERE id = " + user_id)\n');
  git(root, isolated.env, "add", "query.py");

  const text = await cli(isolated, root, "security", "scan");
  assert.equal(text.code, 1, text.stderr);
  assert.match(text.stdout, /app\.ts:2 \[high\] secret\.aws-access-key/u);
  assert.match(text.stdout, /\.env:1 \[high\] secret\.sensitive-file/u);
  assert.match(text.stdout, /query\.py:1 \[high\] code\.sql-string-building/u);
  assert.doesNotMatch(text.stdout, /AKIAQQQQ7EXAMPLE2ZZQ|abcdefghijklmnop/u, "secret values never appear");
  assert.match(text.stdout, /Result: blocked — 3 finding\(s\) at high or above\./u);

  const none = await cli(isolated, root, "security", "scan", "--fail-on", "none");
  assert.equal(none.code, 0);

  const sarifPath = join(root, "out", "scan.sarif");
  const sarif = await cli(isolated, root, "security", "scan", "--format", "sarif", "--output", sarifPath, "--fail-on", "high");
  assert.equal(sarif.code, 1);
  const log = JSON.parse(await readFile(sarifPath, "utf8")) as { version: string; runs: Array<{ results: Array<{ ruleId: string; level: string; partialFingerprints: Record<string, string> }>; tool: { driver: { rules: Array<{ id: string; properties: Record<string, string> }> } } }> };
  assert.ok(isSecurityGateSarif(log), "valid SARIF 2.1.0 shape");
  assert.equal(log.version, "2.1.0");
  assert.equal(log.runs[0]!.results.length, 3);
  assert.ok(log.runs[0]!.results.every((result) => result.level === "error" && /^[0-9a-f]{16}:\d+$/u.test(result.partialFingerprints["orvletScan/v1"]!)));
  assert.ok(log.runs[0]!.tool.driver.rules.every((rule) => rule.properties["security-severity"] === "8.0"));
  assert.doesNotMatch(await readFile(sarifPath, "utf8"), /AKIAQQQQ7EXAMPLE2ZZQ|abcdefghijklmnop/u);
  assert.match(sarif.stderr, /Result: blocked/u);

  const json = await cli(isolated, root, "security", "scan", "--json", "--uncommitted");
  const report = JSON.parse(json.stdout) as { source: string; findings: Array<{ file: string }>; exitCode: number };
  assert.equal(report.source, "uncommitted changes");
  // The working app.ts has no secret any more; the .env (staged, so part of the changes) is still reported.
  assert.ok(!report.findings.some((finding) => finding.file === "app.ts"));
  assert.equal(json.code, report.exitCode);
});

test("baseline: known findings are not gated; tree scan; not a Git repository exits 2", async () => {
  const isolated = await home();
  const root = await repo(isolated);
  await writeFile(join(root, "legacy.js"), "eval(userInput);\n");
  git(root, isolated.env, "add", ".");
  git(root, isolated.env, "commit", "-q", "-m", "legacy");
  const tree = await cli(isolated, root, "security", "scan", "--tree", "--json");
  const report = JSON.parse(tree.stdout) as { findings: Array<{ fingerprint: string; rule: string; file: string }> };
  assert.equal(tree.code, 1);
  assert.equal(report.findings[0]!.rule, "code.js-eval");
  await mkdir(join(root, ".orvlet"), { recursive: true });
  await writeFile(
    join(root, ".orvlet", "security-baseline.json"),
    JSON.stringify({ version: 1, findings: [{ fingerprint: report.findings[0]!.fingerprint, rule: "code.js-eval", file: "legacy.js", status: "accepted" }] }),
  );
  const withBaseline = await cli(isolated, root, "security", "scan", "--tree", "--baseline", ".orvlet/security-baseline.json");
  assert.equal(withBaseline.code, 0, withBaseline.stdout);
  assert.match(withBaseline.stdout, /1 known and 0 dismissed/u);
  const outside = await mkdtemp(join(tmpdir(), "orvlet-not-git-"));
  cleanups.push(() => rm(outside, { recursive: true, force: true }));
  const notGit = await cli(isolated, outside, "security", "scan");
  assert.equal(notGit.code, 2);
  assert.match(notGit.stderr, /Not a Git working tree/u);
});

test("hook: shown before install, a foreign hook is kept unless --force, a real commit is blocked and a clean one passes", async () => {
  const isolated = await home();
  const root = await repo(isolated);
  const hookPath = join(root, ".git", "hooks", "pre-commit");
  await mkdir(dirname(hookPath), { recursive: true });
  await writeFile(hookPath, "#!/bin/sh\necho foreign hook\n");
  await chmod(hookPath, 0o755);

  const show = await cli(isolated, root, "security", "hook", "show");
  assert.equal(show.code, 0, show.stderr + show.stdout);
  assert.match(show.stdout, /another pre-commit hook is installed/u);
  assert.match(show.stdout, /# orvlet-security-hook v1/u);

  const refused = await cli(isolated, root, "security", "hook", "install", "--yes");
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /not Orvlet's/u);
  assert.equal(await readFile(hookPath, "utf8"), "#!/bin/sh\necho foreign hook\n", "the foreign hook is unchanged");

  const noTty = await cli(isolated, root, "security", "hook", "install", "--force");
  assert.equal(noTty.code, 1);
  assert.match(noTty.stderr, /Pass --yes/u);

  const forced = await cli(isolated, root, "security", "hook", "install", "--force", "--yes");
  assert.equal(forced.code, 0, forced.stderr);
  assert.match(forced.stdout, /This hook will be written to/u);
  assert.match(await readFile(hookPath, "utf8"), /# orvlet-security-hook v1/u);
  assert.equal(await readFile(`${hookPath}.orvlet-backup`, "utf8"), "#!/bin/sh\necho foreign hook\n");
  assert.ok(((await stat(hookPath)).mode & 0o111) !== 0, "executable");

  // A real commit through the hook. `orvlet` is not on PATH here, so the hook uses the installing
  // Node executable and CLI script.
  const commitEnv = { ...isolated.env, ...GIT_ENV, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` };
  await writeFile(join(root, "keys.ts"), SEEDED_SECRET);
  git(root, isolated.env, "add", "keys.ts");
  const blocked = spawnSync("git", ["commit", "-m", "add keys"], { cwd: root, env: commitEnv, encoding: "utf8", timeout: 120_000 });
  assert.notEqual(blocked.status, 0, blocked.stdout + blocked.stderr);
  assert.match(blocked.stdout + blocked.stderr, /secret\.aws-access-key/u);
  assert.equal(git(root, isolated.env, "log", "--oneline").trim().split("\n").length, 1, "nothing was committed");

  git(root, isolated.env, "rm", "-q", "--cached", "keys.ts");
  await writeFile(join(root, "clean.ts"), "export const fine = 2;\n");
  git(root, isolated.env, "add", "clean.ts");
  const passed = spawnSync("git", ["commit", "-m", "clean"], { cwd: root, env: commitEnv, encoding: "utf8", timeout: 120_000 });
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.equal(git(root, isolated.env, "log", "--oneline").trim().split("\n").length, 2);

  const removed = await cli(isolated, root, "security", "hook", "remove");
  assert.equal(removed.code, 0);
  assert.match(removed.stdout, /restored the previous hook/u);
  assert.equal(await readFile(hookPath, "utf8"), "#!/bin/sh\necho foreign hook\n");
});

test("the hook script holds no credentials and quotes its fallback", () => {
  const script = renderSecurityHook({ failOn: "medium", withReview: true, maxSeconds: 60, fallback: { execPath: "/opt/node's/bin/node", scriptPath: "/x/orvlet.cjs" } });
  assert.match(script, /security scan --staged --fail-on medium --review --review-optional --max-seconds 60/u);
  assert.match(script, /exec '\/opt\/node'\\''s\/bin\/node' '\/x\/orvlet\.cjs' security scan/u);
  assert.doesNotMatch(script, /KEY=|TOKEN=|Bearer/u);
});

test("--review: model findings join the gate; time and cost caps; --review-optional", { timeout: 300_000 }, async () => {
  const answer = JSON.stringify({ findings: [{ path: "auth.ts", startLine: 1, endLine: 1, severity: "high", title: "Token compared with ==", body: "Use a constant-time comparison." }] });
  let delayMs = 0;
  const model = await startFakeModel(async () => {
    // Unreferenced: a delayed fake answer the gate stopped waiting for never keeps the file alive.
    if (delayMs) await new Promise((done) => setTimeout(done, delayMs).unref());
    return { text: answer };
  });
  cleanups.push(() => model.close());
  const isolated = await home(model.port, { contextWindow: 131_072 });
  const root = await repo(isolated);
  await writeFile(join(root, "auth.ts"), "export const check = (a: string, b: string) => a == b;\n");
  git(root, isolated.env, "add", "auth.ts");

  const reviewed = await cli(isolated, root, "security", "scan", "--review", "--json");
  assert.equal(reviewed.code, 1, reviewed.stderr);
  const report = JSON.parse(reviewed.stdout) as { findings: Array<{ rule: string; file: string }>; review: { status: string; model: string; findingCount: number; costUsd?: number } };
  assert.equal(report.review.status, "done");
  assert.equal(report.review.model, "fixture/fixture-model");
  assert.equal(report.review.costUsd, undefined, "an unpriced model has no cost");
  assert.deepEqual(report.findings.map((finding) => [finding.rule, finding.file]), [["review.security", "auth.ts"]]);
  const focus = String((model.turnRequests.at(-1)!.messages as Array<{ content: unknown }>)[0]!.content);
  assert.match(focus, /Focus on security/u);

  delayMs = 5_000;
  const timedOut = await cli(isolated, root, "security", "scan", "--review", "--max-seconds", "1");
  assert.equal(timedOut.code, 2);
  assert.match(timedOut.stdout, /timed out/u);
  const optional = await cli(isolated, root, "security", "scan", "--review", "--max-seconds", "1", "--review-optional");
  assert.equal(optional.code, 0, "the rule findings alone decide");
  delayMs = 0;

  const priced = await home(model.port, { contextWindow: 131_072, price: { inputPerMillion: 1_000_000, outputPerMillion: 1_000_000 } });
  const pricedRoot = await repo(priced);
  await writeFile(join(pricedRoot, "auth.ts"), "export const check = (a: string, b: string) => a == b;\n");
  git(pricedRoot, priced.env, "add", "auth.ts");
  const capped = await cli(priced, pricedRoot, "security", "scan", "--review", "--max-cost", "1");
  assert.equal(capped.code, 2, capped.stdout + capped.stderr);
  assert.match(capped.stdout, /stopped at the cost cap: The review stopped: it cost \$\d+\.\d{4}, which reaches the cap of \$1\.0000\./u);
});
