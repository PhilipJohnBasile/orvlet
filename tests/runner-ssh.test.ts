// Run with: ORVLET_TEST_SSHD=1 pnpm exec tsx --test tests/runner-ssh.test.ts (needs the CLI bundle).
// specs/headless-server.md, "Runners": an unprivileged sshd on 127.0.0.1 with a scratch HOME is a
// user-owned runner with its own Orvlet configuration. `runner check`, `agent run --runner` (a Bash
// tool call runs on the runner, with no local credential in its environment), handoff of a local
// task (files copied, context carried, remote identity recorded), `runner attach`, an unknown host
// key refused, and a routine of an `orvlet serve` started on the runner.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { userInfo } from "node:os";
import { promisify } from "node:util";
import test, { after, before } from "node:test";
import { startTestSshd, type TestSshd } from "./support/unprivilegedSshd.ts";
import {
  CLI_BUNDLE,
  cliBundleAvailable,
  createTestHome,
  providerConfig,
  runCli,
  startFakeModel,
  waitFor,
  type FakeModel,
  type TestHome,
} from "./support/headlessServer.ts";

const exec = promisify(execFile);
const enabled = process.env.ORVLET_TEST_SSHD === "1" && existsSync("/usr/sbin/sshd") && cliBundleAvailable;
const LOCAL_SECRET = "sk-local-secret-that-must-stay-here";

let sshd: TestSshd;
let model: FakeModel;
let home: TestHome;
let env: NodeJS.ProcessEnv;
let remoteWorkspace: string;
let savedAgent: string | undefined;

before(async () => {
  if (!enabled) return;
  savedAgent = process.env.SSH_AUTH_SOCK;
  delete process.env.SSH_AUTH_SOCK;
  sshd = await startTestSshd();
  model = await startFakeModel([]);
  home = await createTestHome(model.port, "orvlet-runner-");
  // The local user's environment carries a credential; it must never reach the runner.
  env = { ...home.env, OPENAI_API_KEY: LOCAL_SECRET };
  // The runner's own Orvlet configuration (in the SSH session's HOME): its own model, and sandboxed
  // commands in its projects run without asking (the runner owner's choice).
  await mkdir(join(sshd.home, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(sshd.home, ".orvlet", "cli"), { recursive: true });
  await writeFile(join(sshd.home, ".orvlet", "v2", "provider_config.json"), JSON.stringify(providerConfig(model.port)));
  await writeFile(
    join(sshd.home, ".orvlet", "cli", "command-sandbox.json"),
    JSON.stringify({ version: 1, default: { mode: "workspace-write", network: "off", autoApprove: true } }),
  );
  remoteWorkspace = join(sshd.home, "work");
  await mkdir(remoteWorkspace, { recursive: true });
  const knownHosts = join(home.home, "known_hosts");
  await writeFile(knownHosts, `[127.0.0.1]:${sshd.port} ${await sshd.publicKeyLine()}\n`);
  const added = await runCli(
    [
      "runner", "add", "box",
      "--host", "127.0.0.1",
      "--port", String(sshd.port),
      "--user", userInfo().username,
      "--identity-file", sshd.clientKey,
      "--known-hosts-file", knownHosts,
      "--orvlet-command", `${process.execPath} ${CLI_BUNDLE}`,
      "--workspace-root", "~/runs",
    ],
    { env, cwd: home.workspace },
  );
  assert.equal(added.code, 0, added.stderr);
});

after(async () => {
  if (!enabled) return;
  if (savedAgent !== undefined) process.env.SSH_AUTH_SOCK = savedAgent;
  await model?.close();
  await sshd?.stop();
  await home?.cleanup();
});

const skip = !enabled;

test("runner check reaches Orvlet on the runner; an unknown host key is refused", { skip, timeout: 120_000 }, async () => {
  const checked = await runCli(["runner", "check", "box"], { env, cwd: home.workspace });
  assert.equal(checked.code, 0, checked.stderr);
  assert.match(checked.stdout, /Runner box: orvlet /u);

  await writeFile(join(home.home, "empty_known_hosts"), "");
  const added = await runCli(
    ["runner", "add", "stranger", "--host", "127.0.0.1", "--port", String(sshd.port), "--user", userInfo().username, "--identity-file", sshd.clientKey, "--known-hosts-file", join(home.home, "empty_known_hosts"), "--orvlet-command", `${process.execPath} ${CLI_BUNDLE}`],
    { env, cwd: home.workspace },
  );
  assert.equal(added.code, 0, added.stderr);
  const refused = await runCli(["runner", "check", "stranger"], { env, cwd: home.workspace });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /Host key verification failed/u);
});

test("agent run --runner runs the agent and its commands on the runner, without local credentials", { skip, timeout: 180_000 }, async () => {
  model.script.push(
    { toolCall: { id: "call_host", name: "Bash", arguments: { command: "uname -s > runner-uname.txt && env > runner-env.txt && pwd > runner-pwd.txt", description: "Record the runner" } } },
    { text: ["Recorded on the runner."] },
  );
  const result = await runCli(["agent", "run", "--runner", "box", "--cwd", remoteWorkspace, "--prompt", "Record where you run"], { env, cwd: home.workspace });
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /Recorded on the runner\./u);
  assert.equal((await readFile(join(remoteWorkspace, "runner-uname.txt"), "utf8")).trim(), "Darwin");
  assert.equal((await readFile(join(remoteWorkspace, "runner-pwd.txt"), "utf8")).trim(), remoteWorkspace);
  const runnerEnv = await readFile(join(remoteWorkspace, "runner-env.txt"), "utf8");
  assert.ok(!runnerEnv.includes(LOCAL_SECRET), "the local credential never reaches the runner");
  assert.match(runnerEnv, new RegExp(`^HOME=${sshd.home}$`, "mu"), "the agent ran with the runner's own HOME");
  assert.ok(!runnerEnv.includes(home.home), "no local Orvlet path or setting is sent to the runner");
});

test("handoff moves a local task to the runner with its files and context; attach reopens it", { skip, timeout: 240_000 }, async () => {
  // A local task in a Git project.
  await writeFile(join(home.workspace, "tracked.txt"), "tracked\n");
  await writeFile(join(home.workspace, ".gitignore"), "*.log\n");
  await exec("git", ["init", "-q", "-b", "main"], { cwd: home.workspace });
  await exec("git", ["add", "tracked.txt", ".gitignore"], { cwd: home.workspace });
  await writeFile(join(home.workspace, "untracked.txt"), "untracked\n");
  await writeFile(join(home.workspace, "ignored.log"), "ignored\n");
  // A secret file and a nested repository with credentials in its Git config are never copied.
  await writeFile(join(home.workspace, ".env"), "API_KEY=local-only\n");
  await mkdir(join(home.workspace, "vendor-repo"));
  await exec("git", ["init", "-q", "-b", "main"], { cwd: join(home.workspace, "vendor-repo") });
  await writeFile(join(home.workspace, "vendor-repo", "lib.txt"), "lib\n");
  model.script.push({ text: ["I will remember PAPAYA."] });
  const local = await runCli(["agent", "run", "--prompt", "Remember the codeword PAPAYA", "--json"], { env, cwd: home.workspace });
  assert.equal(local.code, 0, local.stderr);
  const sessionId = (local.stdout.trim().split("\n").map((line) => JSON.parse(line)).find((line) => line.type === "session") as { sessionId: string }).sessionId;

  model.script.push({ text: ["Continuing on the runner."] });
  const before = model.turnRequests.length;
  const moved = await runCli(["runner", "handoff", "box", "--session", sessionId, "--cwd", home.workspace], { env, cwd: home.workspace });
  assert.equal(moved.code, 0, `${moved.stdout}\n${moved.stderr}`);
  assert.match(moved.stdout, /Continuing on the runner\./u);
  const remoteRequest = JSON.stringify(model.turnRequests.slice(before).at(0)?.messages);
  assert.match(remoteRequest, /Remember the codeword PAPAYA/u, "the transcript is carried to the runner");
  assert.match(remoteRequest, /I will remember PAPAYA\./u);

  const records = JSON.parse(await readFile(join(home.home, ".orvlet", "cli", "runner-sessions.json"), "utf8")).sessions as Array<Record<string, string>>;
  const record = records.at(-1)!;
  assert.equal(record.fromSessionId, sessionId);
  assert.equal(record.remoteCwd, join(sshd.home, "runs", `project-${sessionId.slice(0, 8)}`));
  assert.equal(record.workspaceIdentity, `remote:ssh:127.0.0.1:${sshd.port}:${userInfo().username}:${record.remoteCwd}`);
  assert.equal(await readFile(join(record.remoteCwd!, "tracked.txt"), "utf8"), "tracked\n");
  assert.equal(await readFile(join(record.remoteCwd!, "untracked.txt"), "utf8"), "untracked\n");
  assert.ok(!existsSync(join(record.remoteCwd!, "ignored.log")), "ignored files are not copied");
  assert.ok(!existsSync(join(record.remoteCwd!, ".env")), "files that may contain secrets are not copied");
  assert.ok(!existsSync(join(record.remoteCwd!, "vendor-repo")), "a nested repository is not copied");
  assert.match(moved.stderr, /Left out files that may contain secrets[^\n]*\.env/u);
  assert.match(moved.stderr, /Left out nested repositories: vendor-repo\//u);

  model.script.push({ text: ["Attached again."] });
  const attached = await runCli(["runner", "attach", "box", record.remoteSessionId!, "--prompt", "Where were we?"], { env, cwd: home.workspace });
  assert.equal(attached.code, 0, `${attached.stdout}\n${attached.stderr}`);
  assert.match(attached.stdout, /Continuing on the runner\./u, "the transcript is replayed");
  assert.match(attached.stdout, /Attached again\./u);
  assert.match(JSON.stringify(model.turnRequests.at(-1)?.messages), /PAPAYA[\s\S]*Where were we\?/u, "the same runner session continues");
});

test("a routine of orvlet serve on the runner runs with the runner's models", { skip, timeout: 180_000 }, async () => {
  await mkdir(join(sshd.home, ".orvlet", "cli", "serve"), { recursive: true, mode: 0o700 });
  await writeFile(
    join(sshd.home, ".orvlet", "cli", "serve", "serve.json"),
    JSON.stringify({ version: 1, routines: [{ name: "nightly", schedule: { cron: "* * * * *" }, cwd: remoteWorkspace, prompt: "Routine on the runner", mode: "plan" }] }),
  );
  const knownHosts = join(home.home, "known_hosts");
  const serve = spawn(
    "ssh",
    ["-T", "-o", "BatchMode=yes", "-o", `UserKnownHostsFile=${knownHosts}`, "-o", "StrictHostKeyChecking=yes", "-i", sshd.clientKey, "-p", String(sshd.port), `${userInfo().username}@127.0.0.1`, "--", `${process.execPath} ${CLI_BUNDLE} serve --port 0 --workspace ${remoteWorkspace}`],
    { env: { PATH: process.env.PATH, HOME: home.home }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  serve.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  serve.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  try {
    await waitFor(() => (model.turnRequests.some((body) => JSON.stringify(body.messages).includes("Routine on the runner")) ? true : undefined), 120_000, `routine run\n${output}`);
    assert.match(output, /listening on http:\/\/127\.0\.0\.1:/u);
  } finally {
    const serverFile = join(sshd.home, ".orvlet", "cli", "serve", "server.json");
    const pid = existsSync(serverFile) ? (JSON.parse(await readFile(serverFile, "utf8")) as { pid: number }).pid : undefined;
    if (pid) process.kill(pid, "SIGTERM");
    await waitFor(() => (existsSync(serverFile) ? undefined : true), 30_000, "remote serve stop").catch(() => undefined);
    serve.kill("SIGTERM");
  }
});

