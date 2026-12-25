// Run with: ORVLET_TEST_SSHD=1 pnpm exec tsx --test tests/runner-environments.test.ts
// specs/cloud-environment-profiles.md and specs/remote-exec-environments.md: the built CLI against an
// unprivileged sshd on 127.0.0.1 (tests/support/runnerEnvironment.ts): profiles, check, provision,
// env exec, the RemoteExec port, and an agent turn that calls RemoteExec. The runner is this Mac
// with a scratch HOME, so this is not evidence for a Linux host or a real network.
// Needs the CLI built (`pnpm --dir apps/orvlet-cli --filter "@orvlet/cli..." build`).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createNodeRemoteExecPort, runRemoteCommand } from "../apps/orvlet-cli/packages/adapters/src/environments/remote-exec-port.ts";
import { buildStopScript, findRunnerEnvironment, runScriptOnRunner, runnerEnvironmentPaths } from "../packages/shared/src/node/runner-environments/index.ts";
import { startFakeModel, type FakeModel } from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";
import { sshdAvailable } from "./support/unprivilegedSshd.ts";
import { runnerTestsEnabled, startTestRunner, type TestRunner } from "./support/runnerEnvironment.ts";

const enabled = runnerTestsEnabled && sshdAvailable;
let runner: TestRunner;

before(async () => {
  if (enabled) runner = await startTestRunner();
});
after(async () => {
  if (enabled) await runner.stop();
});

function gitIn(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" },
  });
}

test("profile validation refuses unsafe hosts, folders, secret variables and duplicates", { skip: !enabled }, async () => {
  const add = (name: string, host: string, dir: string, extra: string[] = []) =>
    runner.cli(["env", "add", name, "--host", host, "--dir", dir, ...extra]);
  let result = await add("Bad Name", "runner", "~/x");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /name: Use lowercase letters/u);
  result = await runner.cli(["env", "add", "x", "--host=-oProxyCommand=touch", "--dir", "~/x"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /host: .*cannot start with '-'|host: Use an SSH destination/u);
  result = await add("x", "runner", "~/a/../b");
  assert.match(result.stderr, /cannot contain '\.\.'/u);
  result = await add("x", "runner", "~/x", ["--env", "OPENAI_API_KEY=sk-1"]);
  assert.match(result.stderr, /Keep secrets on the runner/u);
  result = await add("x", "runner", "relative/x");
  assert.match(result.stderr, /Use an absolute folder/u);
  assert.equal(existsSync(join(runner.local.home, ".orvlet", "cli", "runner-environments.json")), false, "nothing was written");
});

test("check, provision (clone and setup), a second provision and a non-empty folder", { skip: !enabled }, async () => {
  // A repository that exists on the runner.
  const origin = join(runner.sshd.dir, "origin");
  await mkdir(origin, { recursive: true });
  gitIn(origin, "init", "-q", "-b", "main");
  await writeFile(join(origin, "README.md"), "hello from origin\n");
  gitIn(origin, "add", "README.md");
  gitIn(origin, "commit", "-q", "-m", "first");
  await writeFile(join(runner.local.home, "setup.sh"), 'echo "setup $SETUP_MARK" > setup-ran.txt\necho setup-output\n');
  let result = await runner.addEnvironment("build", "~/runners/app", [
    "--repository",
    origin,
    "--ref",
    "main",
    "--setup-file",
    join(runner.local.home, "setup.sh"),
    "--env",
    "SETUP_MARK=hello",
    "--description",
    "Test runner",
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Added build \(ssh:\/\/runner\/~\/runners\/app\)/u);
  assert.equal((await runner.addEnvironment("build", "~/runners/app")).code, 1, "a duplicate name is refused");

  result = await runner.cli(["env", "check", "build"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Connected to build/u);
  assert.match(result.stdout, /Git: git version/u);
  assert.match(result.stdout, /Folder: missing/u);
  assert.match(result.stdout, /Orvlet: \S+/u);
  assert.doesNotMatch(result.stdout, /Orvlet: not found/u);

  result = await runner.cli(["env", "provision", "build"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /setup-output/u);
  assert.match(result.stdout, /Provisioned\./u);
  const folder = join(runner.sshd.home, "runners", "app");
  assert.equal(await readFile(join(folder, "README.md"), "utf8"), "hello from origin\n");
  assert.equal(await readFile(join(folder, "setup-ran.txt"), "utf8"), "setup hello\n");
  const state = JSON.parse(await readFile(join(runner.local.home, ".orvlet", "cli", "environments-state.json"), "utf8"));
  assert.equal(state.build.exitCode, 0);
  assert.equal(state.build.identity, "ssh://runner/~/runners/app");
  assert.match(state.build.setupSha256, /^[0-9a-f]{64}$/u);
  result = await runner.cli(["env", "list"]);
  assert.match(result.stdout, /^build\tssh:\/\/runner\/~\/runners\/app\tprovisioned /mu);

  result = await runner.cli(["env", "provision", "build"]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /already a Git repository; it is left as it is/u);

  await mkdir(join(runner.sshd.home, "busy"), { recursive: true });
  await writeFile(join(runner.sshd.home, "busy", "keep.txt"), "mine\n");
  assert.equal((await runner.addEnvironment("busy", "~/busy", ["--repository", origin])).code, 0);
  result = await runner.cli(["env", "provision", "busy"]);
  assert.equal(result.code, 96);
  assert.match(result.stderr, /not empty and not a Git repository; nothing was cloned/u);
  assert.equal(existsSync(join(runner.sshd.home, "busy", "README.md")), false);
  assert.equal(await readFile(join(runner.sshd.home, "busy", "keep.txt"), "utf8"), "mine\n");
});

test("env exec: folder, variables, exit code, closed stdin, missing folder and timeout", { skip: !enabled }, async () => {
  let result = await runner.cli(["env", "exec", "build", "--", "pwd; echo \"mark=$SETUP_MARK\"; cat; exit 7"], { stdin: "should not reach the command\n" });
  assert.equal(result.code, 7, result.stderr);
  assert.match(result.stdout, /runners\/app\n/u);
  assert.match(result.stdout, /mark=hello/u);
  assert.doesNotMatch(result.stdout, /should not reach/u);

  assert.equal((await runner.addEnvironment("nowhere", "~/does-not-exist")).code, 0);
  result = await runner.cli(["env", "exec", "nowhere", "--", "true"]);
  assert.equal(result.code, 97);
  assert.match(result.stderr, /The folder ~\/does-not-exist does not exist on the runner\. Run `orvlet env provision nowhere`\./u);

  const started = Date.now();
  result = await runner.cli(["env", "exec", "build", "--timeout", "1", "--", "sh -c 'sleep 34; true' & sleep 31; echo late"]);
  assert.equal(result.code, 124);
  assert.match(result.stderr, /did not finish within 1 s/u);
  assert.doesNotMatch(result.stdout, /late/u);
  assert.ok(Date.now() - started < 15_000);
  await assertNoProcess("sleep 31");
  await assertNoProcess("sleep 34", "a grandchild in the command's process group is stopped too");
});

test("an unknown host key fails without a prompt", { skip: !enabled }, async () => {
  const strangerConfig = join(runner.sshd.dir, "ssh_config_stranger");
  // The user's own configuration tries to weaken host-key checking and forward the agent; the
  // command-line options win (specs/cloud-environment-profiles.md, "Connections").
  const config = (await readFile(runner.sshConfig, "utf8"))
    .replace(/UserKnownHostsFile .*/u, `UserKnownHostsFile ${join(runner.sshd.dir, "empty_known_hosts")}`)
    .replace(/StrictHostKeyChecking yes/u, "StrictHostKeyChecking no\n  ForwardAgent yes\n  PermitLocalCommand yes\n  LocalCommand touch " + join(runner.sshd.dir, "local-command-ran"));
  await writeFile(strangerConfig, config);
  await writeFile(join(runner.sshd.dir, "empty_known_hosts"), "");
  assert.equal((await runner.cli(["env", "add", "stranger", "--host", "runner", "--dir", "~/x", "--ssh-config", strangerConfig])).code, 0);
  const started = Date.now();
  const result = await runner.cli(["env", "check", "stranger"], { stdin: "yes\n" });
  assert.equal(result.code, 255);
  assert.match(result.stderr, /Host key verification failed/u);
  assert.ok(Date.now() - started < 20_000);
  assert.equal(await readFile(join(runner.sshd.dir, "empty_known_hosts"), "utf8"), "", "no key was accepted");
  assert.equal(existsSync(join(runner.sshd.dir, "local-command-ran")), false, "no LocalCommand ran");
});

test("the RemoteExec port: listing, output limit, timeout and cancellation", { skip: !enabled }, async () => {
  const port = await createNodeRemoteExecPort({ env: { ...runner.local.env, SSH_AUTH_SOCK: "" } });
  assert.ok(port);
  assert.deepEqual(
    port.environments().map((environment) => environment.name),
    ["build", "busy", "nowhere", "stranger"],
  );
  assert.equal(port.environments()[0]!.description, "Test runner");
  const big = await port.run({ environment: "build", command: "head -c 1500000 /dev/zero | tr '\\0' 'x'", timeoutMs: 60_000 });
  assert.equal(big.exitCode, 0);
  assert.match(big.stdout, /^\[\d+ earlier bytes of stdout not kept\]\n/u);
  assert.ok(big.stdout.length <= 1024 * 1024 + 100);
  const slow = await port.run({ environment: "build", command: "sleep 32", timeoutMs: 1_000 });
  assert.equal(slow.timedOut, true);
  assert.equal(slow.exitCode, null);
  await assertNoProcess("sleep 32");
  const controller = new AbortController();
  const cancelled = port.run({ environment: "build", command: "sh -c 'sleep 35; true' & sleep 33", timeoutMs: 60_000, signal: controller.signal });
  setTimeout(() => controller.abort(), 1_000);
  const started = Date.now();
  assert.equal((await cancelled).exitCode, null);
  assert.ok(Date.now() - started < 15_000);
  await assertNoProcess("sleep 33");
  await assertNoProcess("sleep 35", "a cancel stops the whole group");
  await assert.rejects(port.run({ environment: "gone", command: "true", timeoutMs: 5_000 }), /No runner environment named gone/u);

  // A cancel that reaches the runner before the command started stops it before it runs.
  const environment = await findRunnerEnvironment(runnerEnvironmentPaths(runner.local.env).file, "build");
  const token = "00000000000000aa";
  const env = { ...runner.local.env, SSH_AUTH_SOCK: "" };
  assert.equal((await runScriptOnRunner(environment, buildStopScript(token), { env })).exitCode, 0);
  const early = await runRemoteCommand(environment, "touch early-cancel-ran", { token, env, timeoutMs: 30_000 });
  assert.equal(early.exitCode, 130);
  assert.match(early.stderr, /cancelled before it started/u);
  assert.equal(existsSync(join(runner.sshd.home, "runners", "app", "early-cancel-ran")), false);
  // The marker is consumed: the same token runs normally afterwards.
  assert.equal((await runRemoteCommand(environment, "true", { token, env, timeoutMs: 30_000 })).exitCode, 0);

  // A child that leaves the group and keeps writing does not hold the connection open.
  const escape = `perl -e 'setpgrp(0,0); $0="orvlet-escaped-writer"; $|=1; for (1..40) { print "tick\\n"; sleep 1 }' &`;
  const escapedStart = Date.now();
  const escaped = await port.run({ environment: "build", command: `echo start; ${escape} sleep 36`, timeoutMs: 2_000 });
  assert.equal(escaped.timedOut, true);
  assert.ok(Date.now() - escapedStart < 12_000, `returned after ${Date.now() - escapedStart} ms`);
  assert.match(escaped.stdout, /^start\n/u);
  await assertNoProcess("sleep 36");
  const endedStart = Date.now();
  const ended = await port.run({ environment: "build", command: `${escape} echo done`, timeoutMs: 60_000 });
  assert.equal(ended.exitCode, 0);
  assert.match(ended.stdout, /done/u);
  assert.ok(Date.now() - endedStart < 12_000, `returned after ${Date.now() - endedStart} ms`);
  const cleanup = spawnSync("pkill", ["-f", "orvlet-escaped-writer"], { encoding: "utf8" });
  assert.ifError(cleanup.error);
  assert.ok(cleanup.status === 0 || cleanup.status === 1,
    `escaped-writer cleanup failed: status ${cleanup.status}, signal ${cleanup.signal}, ${cleanup.stderr}`);

  // Already cancelled: nothing is launched, not even a connection.
  const aborted = new AbortController();
  aborted.abort();
  const none = await runRemoteCommand(environment, "touch aborted-ran", { env, timeoutMs: 30_000, signal: aborted.signal, sshProgram: "/nonexistent/ssh" });
  assert.equal(none.cancelled, true);
  assert.equal(none.exitCode, null);
  assert.equal(existsSync(join(runner.sshd.home, "runners", "app", "aborted-ran")), false);
});

test("an agent turn runs RemoteExec on the runner in Full access, and is denied by default", { skip: !enabled, timeout: 120_000 }, async () => {
  const script = (file: string) => [
    { toolCall: { name: "RemoteExec", arguments: { environment: "build", command: `echo remote-$SETUP_MARK > ${file}; echo done-remote` } } },
    { text: "Finished." },
  ];
  let model: FakeModel = await startFakeModel(script("agent-touched.txt"));
  try {
    await rewriteLocalProvider(model.port);
    const result = await runner.cli(["exec", "--cwd", runner.local.workspace, "--mode", "yolo", "Run the remote command"], { timeoutMs: 90_000 });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), "Finished.");
    const offered = JSON.stringify(model.turnRequests[0]?.tools ?? []);
    assert.match(offered, /RemoteExec/u);
    assert.match(offered, /build \(runner, folder ~\/runners\/app\): Test runner/u);
    assert.match(JSON.stringify(model.turnRequests[1]?.messages ?? []), /Exit code 0 on build \(runner\)\..*done-remote/su);
    assert.equal(await readFile(join(runner.sshd.home, "runners", "app", "agent-touched.txt"), "utf8"), "remote-hello\n");
  } finally {
    await model.close();
  }
  model = await startFakeModel(script("denied-touched.txt"));
  try {
    await rewriteLocalProvider(model.port);
    const result = await runner.cli(["exec", "--cwd", runner.local.workspace, "Run the remote command"], { timeoutMs: 90_000 });
    assert.equal(result.code, 0, result.stderr);
    const toolResult = JSON.stringify(model.turnRequests[1]?.messages?.slice(-1) ?? []);
    assert.doesNotMatch(toolResult, /Exit code \d+ on build/u);
    assert.match(toolResult, /denied|not allowed|permission/iu);
    assert.equal(existsSync(join(runner.sshd.home, "runners", "app", "denied-touched.txt")), false, "nothing ran on the runner");
  } finally {
    await model.close();
  }
});

/** The runner stopped the command: no process of it is left behind. */
async function assertNoProcess(pattern: string, message?: string) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    let found = "";
    try {
      found = execFileSync("pgrep", ["-lf", pattern], { encoding: "utf8" });
    } catch {
      return;
    }
    if (!found.trim()) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  const left = (() => { try { return execFileSync("pgrep", ["-lf", pattern], { encoding: "utf8" }); } catch { return ""; } })();
  assert.fail(`${message ?? `A process matching "${pattern}" is still running on the runner.`} ${left}`);
}

/** Points the local isolated home's provider at a scripted model. */
async function rewriteLocalProvider(port: number) {
  const file = join(runner.local.home, ".orvlet", "v2", "provider_config.json");
  await writeFile(
    file,
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: "fixture",
              templateId: "local-openai-compatible",
              providerName: "Fixture",
              enabled: true,
              config: {
                group: "standard-personal",
                access: { type: "api-key" },
                api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${port}/v1` },
                personalModelIds: ["fixture-model"],
              },
            },
          ],
        },
        modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
        defaultModelSelection: { providerId: "fixture", modelId: "fixture-model" },
      },
    }),
  );
}
