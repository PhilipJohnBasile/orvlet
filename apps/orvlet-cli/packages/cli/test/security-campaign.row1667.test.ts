// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/security-campaign.row1667.test.ts
// (needs the built CLI bundle apps/orvlet-cli/packages/cli/dist/orvlet.cjs)
// Security campaigns (specs/security-gate.md, "Campaigns"; ledger row 1667): the built CLI over three
// real repositories in an isolated home. The process is killed while it scans the third repository;
// resume scans only that one; retry of one repository rescans only it; a second runner is refused
// while the first lives; a clone URL needs --allow-clone and a confirmation (a local bare repository).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { SecurityCampaignStore, securityCampaignSchema, type SecurityCampaign } from "../src/security/security-campaign.ts";
import { CLI_BUNDLE, createIsolatedHome, runCli, type IsolatedHome } from "./headless-harness.ts";

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

let isolated: IsolatedHome;
after(async () => {
  await isolated?.cleanup();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: { ...isolated.env, ...GIT_ENV }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

async function makeRepo(name: string, files: Record<string, string>): Promise<string> {
  const root = join(isolated.home, "repos", name);
  await mkdir(root, { recursive: true });
  git(root, "init", "-q", "-b", "main");
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), content);
  }
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "initial");
  return root;
}

function campaignsDir(): string {
  return join(isolated.home, ".orvlet", "cli", "security-campaigns");
}

async function onlyCampaign(): Promise<SecurityCampaign> {
  const names = (await readdir(campaignsDir())).filter((name) => name.endsWith(".json"));
  assert.equal(names.length, 1, names.join(", "));
  return securityCampaignSchema.parse(JSON.parse(await readFile(join(campaignsDir(), names[0]!), "utf8")));
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const env = () => ({ ...isolated.env, ...GIT_ENV });

test("a killed campaign resumes only the unfinished repository; retry rescans only the named one", { timeout: 600_000 }, async () => {
  isolated = await createIsolatedHome();
  const one = await makeRepo("one", { "a.js": "eval(input);\n" });
  const two = await makeRepo("two", { "b.py": "subprocess.run(cmd, shell=True)\n" });
  // A large third repository keeps its scan running long enough to kill the process during it.
  const big: Record<string, string> = { "keys.ts": `export const k = "AKIA${"Q".repeat(4)}7EXAMPLE2ZZQ";\n` };
  for (let index = 0; index < 4_000; index += 1) big[`src/m${index}.ts`] = `export const v${index} = ${index};\n`.repeat(400);
  const three = await makeRepo("three", big);

  const child = spawn(process.execPath, [CLI_BUNDLE, "security", "campaign", "start", "--repo", one, "--repo", two, "--repo", three, "--concurrency", "1", "--name", "Three repos"], {
    cwd: isolated.home,
    env: env(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  await waitFor(async () => {
    const campaign = await onlyCampaign();
    return campaign.repositories[2]!.status === "running";
  }, 120_000, "the third repository to start");
  child.kill("SIGKILL");
  await once(child, "exit");
  const interrupted = await onlyCampaign();
  assert.deepEqual(interrupted.repositories.map((repository) => repository.status), ["done", "done", "running"], output);
  const firstFinish = interrupted.repositories[0]!.finishedAt;

  const status = await runCli(["security", "campaign", "status", interrupted.id], { cwd: isolated.home, env: env() });
  assert.equal(status.code, 0);
  assert.match(status.stdout, /\[running\] .*three/u);
  assert.match(status.stdout, /1 not finished: orvlet security campaign resume/u);

  const resumed = await runCli(["security", "campaign", "resume", interrupted.id], { cwd: isolated.home, env: env(), timeoutMs: 300_000 });
  assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
  assert.doesNotMatch(resumed.stderr, /Scanning .*\/one|Scanning .*\/two/u, "finished repositories are not scanned again");
  assert.match(resumed.stderr, /Scanning .*\/three/u);
  const after = await onlyCampaign();
  assert.deepEqual(after.repositories.map((repository) => [repository.status, repository.attempts]), [["done", 1], ["done", 1], ["done", 2]]);
  assert.equal(after.repositories[0]!.finishedAt, firstFinish);
  assert.equal(after.repositories[0]!.findings![0]!.rule, "code.js-eval");
  assert.equal(after.repositories[1]!.findings![0]!.rule, "code.shell-true");
  assert.equal(after.repositories[2]!.findings![0]!.rule, "secret.aws-access-key");
  assert.equal(after.repositories[2]!.filesScanned, 4_001);
  assert.match(resumed.stdout, /\[done\] .*one — 1 high, 0 medium, 0 low \(1 blocking\)\n {6}a\.js:1 \[high\] code\.js-eval/u);

  const retried = await runCli(["security", "campaign", "retry", after.id, "--repo", two], { cwd: isolated.home, env: env() });
  assert.equal(retried.code, 0, retried.stderr);
  assert.match(retried.stderr, /Scanning .*\/two/u);
  assert.doesNotMatch(retried.stderr, /Scanning .*\/(one|three)/u);
  const final = await onlyCampaign();
  assert.deepEqual(final.repositories.map((repository) => repository.attempts), [1, 2, 2]);
  const missing = await runCli(["security", "campaign", "retry", after.id, "--repo", join(isolated.home, "elsewhere")], { cwd: isolated.home, env: env() });
  assert.equal(missing.code, 2);
});

test("lock: a second runner is refused while the first lives; a dead runner's lock is taken over", async () => {
  const store = new SecurityCampaignStore(campaignsDir());
  const id = (await onlyCampaign()).id;
  const release = await store.lock(id, 111, () => true);
  await assert.rejects(store.lock(id, 222, () => true), /already running \(process 111\)/u);
  const takeover = await store.lock(id, 333, (pid) => pid !== 111);
  await takeover();
  await release();
});

test("clone URLs need --allow-clone and a confirmation; the clone is scanned locally", { timeout: 300_000 }, async () => {
  const source = await makeRepo("remote-source", { "c.go": 'exec.Command("sh", "-c", "ls " + dir)\n' });
  const bare = join(isolated.home, "bare.git");
  git(isolated.home, "clone", "-q", "--bare", source, bare);
  const url = `file://${bare}`;
  const refused = await runCli(["security", "campaign", "start", "--repo", url], { cwd: isolated.home, env: env() });
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /pass --allow-clone/u);
  const noPrompt = await runCli(["security", "campaign", "start", "--repo", url, "--allow-clone"], { cwd: isolated.home, env: env() });
  assert.equal(noPrompt.code, 2);
  assert.match(noPrompt.stderr, /Pass --yes/u);
  const before = (await readdir(campaignsDir())).filter((name) => name.endsWith(".json")).length;
  const cloned = await runCli(["security", "campaign", "start", "--repo", url, "--allow-clone", "--yes", "--", "--fail-on", "medium"], { cwd: isolated.home, env: env(), timeoutMs: 120_000 });
  assert.equal(cloned.code, 0, cloned.stdout + cloned.stderr);
  assert.match(cloned.stdout, /These repositories will be cloned/u);
  const names = (await readdir(campaignsDir())).filter((name) => name.endsWith(".json"));
  assert.equal(names.length, before + 1);
  const id = /Started campaign (\S+)\./u.exec(cloned.stdout)![1]!;
  const campaign = securityCampaignSchema.parse(JSON.parse(await readFile(join(campaignsDir(), `${id}.json`), "utf8")));
  assert.equal(campaign.repositories[0]!.url, url);
  assert.ok(campaign.repositories[0]!.path.startsWith(join(campaignsDir(), id, "clones")));
  assert.equal(campaign.repositories[0]!.findings![0]!.rule, "code.go-shell-exec");
  assert.deepEqual(campaign.scanArgs, ["--fail-on", "medium"]);
  const staged = await runCli(["security", "campaign", "start", "--repo", source, "--", "--staged"], { cwd: isolated.home, env: env() });
  assert.equal(staged.code, 2);
  assert.match(staged.stderr, /committed or working-tree content/u);
});
