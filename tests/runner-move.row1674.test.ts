// Moving a task and its repository state between this Mac and a runner (specs/task-host-move.md;
// ledger row 1674). A local task on a branch with uncommitted changes moves to a runner worktree on
// the same base commit with the same changes (a file that may contain secrets stays here); the
// runner's agent continues it with the earlier conversation and changes files; it moves back into a
// managed local worktree with the runner's changes, and a new local task continues with the runner's
// conversation. Both sides' session ids and workspace identities are recorded; the user's own
// checkout never changes. Every check of the runner's files goes over SSH, so the same test runs
// against the scratch loopback sshd or a real second account or machine. It needs the CLI bundle.
//
// Runner (one of):
//   ORVLET_TEST_SSHD=1                      an unprivileged sshd on 127.0.0.1 with a scratch HOME.
//   ORVLET_TEST_RUNNER_HOST=<host>          an SSH account the owner provides (second macOS user or
//   ORVLET_TEST_RUNNER_USER=<user>          second Mac). ORVLET_TEST_RUNNER_PATH is an absolute,
//   ORVLET_TEST_RUNNER_PATH=<abs folder>    empty folder there that the test may write in (the
//   ORVLET_TEST_RUNNER_IDENTITY_FILE=<key>  runner's Orvlet HOME is <path>/home, its worktrees
//   ORVLET_TEST_RUNNER_KNOWN_HOSTS=<file>   <path>/runs); nothing outside it is written. The key
//   ORVLET_TEST_RUNNER_ORVLET_COMMAND=<cmd> must load without a passphrase prompt; the known-hosts
//   [ORVLET_TEST_RUNNER_PORT=22]            file must already hold the host key (no first-use trust).
//   [ORVLET_TEST_RUNNER_MODEL_URL=<url>]    the command starts Orvlet there (for example
//                                           `/usr/local/bin/node /opt/orvlet/orvlet.cjs`). The model
//                                           URL is the OpenAI-compatible base URL as the runner
//                                           reaches it; the default (this Mac's 127.0.0.1) only
//                                           works for a runner on this Mac.
// Model (one of):
//   default                                 a scripted model on 127.0.0.1.
//   ORVLET_TEST_MOVE_ENGINE_HOME=<home>     a real local model served by the Orvlet Engine from the
//   [ORVLET_ENGINE_EXECUTABLE=<engine>]     model files already in <home> (nothing is downloaded),
//   [ORVLET_TEST_MOVE_MODEL=<id part>]      default mlx-community/Qwen3-4B-Instruct-2507-4bit, for
//   [ORVLET_TEST_MOVE_RECEIPT=<json>]       both sides; the receipt records what each side did.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { tmpdir, userInfo } from "node:os";
import { promisify } from "node:util";
import test, { after, before } from "node:test";
import { startTestSshd, type TestSshd } from "./support/unprivilegedSshd.ts";
import { CLI_BUNDLE, cliBundleAvailable, createTestHome, providerConfig, runCli, startFakeModel, type FakeModel, type TestHome } from "./support/headlessServer.ts";

const exec = promisify(execFile);
const ENV = process.env;
const external = ENV.ORVLET_TEST_RUNNER_HOST?.trim() ? {
  host: ENV.ORVLET_TEST_RUNNER_HOST.trim(),
  port: Number(ENV.ORVLET_TEST_RUNNER_PORT?.trim() || "22"),
  user: ENV.ORVLET_TEST_RUNNER_USER?.trim() ?? "",
  path: ENV.ORVLET_TEST_RUNNER_PATH?.trim() ?? "",
  identityFile: ENV.ORVLET_TEST_RUNNER_IDENTITY_FILE?.trim() ?? "",
  knownHosts: ENV.ORVLET_TEST_RUNNER_KNOWN_HOSTS?.trim() ?? "",
  orvletCommand: ENV.ORVLET_TEST_RUNNER_ORVLET_COMMAND?.trim() ?? "",
  modelUrl: ENV.ORVLET_TEST_RUNNER_MODEL_URL?.trim(),
} : undefined;
const engineHome = ENV.ORVLET_TEST_MOVE_ENGINE_HOME?.trim();
const requestedModel = ENV.ORVLET_TEST_MOVE_MODEL?.trim() || "mlx-community/Qwen3-4B-Instruct-2507-4bit";
const enabled = cliBundleAvailable && (external !== undefined || (ENV.ORVLET_TEST_SSHD === "1" && existsSync("/usr/sbin/sshd")));
const GIT_ENV = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
const CONTEXT_TOKENS = 32_768;

interface Runner {
  host: string;
  port: number;
  user: string;
  identityFile: string;
  knownHosts: string;
  /** The runner's workspace root as `orvlet runner add` gets it, and as an absolute path there. */
  workspaceRoot: string;
  absoluteRoot: string;
  orvletCommand: string;
  /** The runner's Orvlet HOME (scratch). */
  orvletHome: string;
}

/** The model both sides use, and what it was asked. */
interface ModelUnderTest {
  real: boolean;
  modelId: string;
  /** Base URL (`…/v1`) for this Mac's Orvlet. */
  url: string;
  requestsSince(mark: number): string[];
  /** What the model answered since `mark` (text and tool calls), for the receipt. */
  answersSince(mark: number): Array<{ text: string; toolCalls: Array<{ name: string; arguments: string }>; offeredTools?: number; offersBash?: boolean; promptTail?: string }>;
  mark(): number;
  close(): Promise<void>;
}

let sshd: TestSshd | undefined;
let fake: FakeModel | undefined;
let model: ModelUnderTest;
let runner: Runner;
let home: TestHome;
let env: NodeJS.ProcessEnv;
let savedAgent: string | undefined;
const teardown: Array<() => Promise<unknown>> = [];
const receipt: Record<string, unknown> = { startedAt: new Date().toISOString() };

const git = async (cwd: string, ...args: string[]) => (await exec("git", args, { cwd, env: { ...process.env, ...GIT_ENV } })).stdout;
const shQuote = (value: string) => `'${value.replace(/'/gu, `'\\''`)}'`;

/** Runs a POSIX sh command on the runner over SSH with the test's key and known hosts. */
function onRunner(command: string, input?: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", [
      "-p", String(runner.port), "-i", runner.identityFile, "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes",
      "-o", `UserKnownHostsFile=${runner.knownHosts}`, "-o", "StrictHostKeyChecking=yes", "-F", "/dev/null",
      `${runner.user}@${runner.host}`, `/bin/sh -c ${shQuote(command)}`,
    ], { stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: home.home } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}
async function runnerOut(command: string, input?: string): Promise<string> {
  const result = await onRunner(command, input);
  assert.equal(result.code, 0, `runner: ${command}\n${result.stderr}`);
  return result.stdout;
}
const runnerExists = async (path: string) => (await runnerOut(`if test -e ${shQuote(path)}; then echo yes; else echo no; fi`)).trim() === "yes";
const runnerRead = (path: string) => runnerOut(`cat ${shQuote(path)}`);
const runnerGit = (cwd: string, ...args: string[]) => runnerOut(`git -C ${shQuote(cwd)} ${args.map(shQuote).join(" ")}`);

function modelConfig(url: URL, modelId: string) {
  const config = providerConfig(Number(url.port), url.hostname) as ReturnType<typeof providerConfig> & { config: any };
  const rule = config.config.providerConfigRules.providerRules[0];
  rule.config.api.baseUrl = url.href.replace(/\/$/u, "");
  rule.config.personalModelIds = [modelId];
  config.config.defaultModelSelection.modelId = modelId;
  config.config.modelConfigRules.providerModelRules = [{ providerId: "fixture", modelId, config: { properties: { contextWindow: CONTEXT_TOKENS } } }];
  return config;
}

async function startModel(): Promise<ModelUnderTest> {
  if (!engineHome) {
    fake = await startFakeModel([]);
    const scripted = fake;
    return {
      real: false,
      modelId: "fixture-model",
      url: `http://127.0.0.1:${scripted.port}/v1`,
      mark: () => scripted.turnRequests.length,
      requestsSince: (mark) => scripted.turnRequests.slice(mark).map((request) => JSON.stringify(request.messages)),
      answersSince: () => [],
      close: () => scripted.close(),
    };
  }
  const { startOrvletEngineProcess } = await import("../packages/desktop/src/main/orvletEngineProcess.ts");
  const { startRecordingRelay } = await import("../apps/orvlet-cli/packages/bootstrap/test/memory-rag-relay.ts");
  const state = await mkdtemp(join(tmpdir(), "orvlet-move-engine-"));
  teardown.push(() => rm(state, { recursive: true, force: true }));
  const token = randomBytes(32).toString("hex");
  const engine = await startOrvletEngineProcess({
    executablePath: ENV.ORVLET_ENGINE_EXECUTABLE ?? join(import.meta.dirname, "..", "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine"),
    token,
    engineOptions: { home: engineHome, stateDirectory: state, promptReuse: true, idleUnloadSeconds: 0 } as never,
    logger: { info() {}, warn() {} } as never,
    startTimeoutMs: 60_000,
  });
  teardown.push(() => engine.stop());
  const models = (await engine.request("listModels")) as Array<{ id: string }>;
  const found = models.find((candidate) => candidate.id.includes(requestedModel));
  assert.ok(found, `a cached model matching ${requestedModel} is required; nothing is downloaded`);
  await engine.request("load", { model: found.id, contextTokens: CONTEXT_TOKENS });
  const relay = await startRecordingRelay(new URL(`http://127.0.0.1:${engine.port}/v1`), token);
  receipt.model = { requested: requestedModel, id: found.id, engine: "Orvlet Engine (release build)", contextTokens: CONTEXT_TOKENS };
  return {
    real: true,
    modelId: found.id,
    url: `http://127.0.0.1:${relay.port}/v1`,
    mark: () => relay.exchanges.length,
    requestsSince: (mark) => relay.exchanges.slice(mark).filter((exchange) => exchange.kind === "main").map((exchange) => exchange.request),
    answersSince: (mark) => relay.exchanges.slice(mark).filter((exchange) => exchange.kind === "main").map((exchange) => ({ text: exchange.responseText.slice(0, 2000), toolCalls: exchange.responseToolCalls, offeredTools: exchange.tools.length, offersBash: exchange.tools.includes("Bash"), promptTail: exchange.request.slice(-600) })),
    close: () => relay.close(),
  };
}

async function prepareRunner(): Promise<Runner> {
  if (!external) {
    sshd = await startTestSshd();
    const knownHosts = join(home.home, "known_hosts");
    await writeFile(knownHosts, `[127.0.0.1]:${sshd.port} ${await sshd.publicKeyLine()}\n`);
    return {
      host: "127.0.0.1", port: sshd.port, user: userInfo().username, identityFile: sshd.clientKey, knownHosts,
      workspaceRoot: "~/runs", absoluteRoot: join(sshd.home, "runs"), orvletCommand: `${process.execPath} ${CLI_BUNDLE}`, orvletHome: sshd.home,
    };
  }
  for (const [name, value] of Object.entries({ ORVLET_TEST_RUNNER_USER: external.user, ORVLET_TEST_RUNNER_PATH: external.path, ORVLET_TEST_RUNNER_IDENTITY_FILE: external.identityFile, ORVLET_TEST_RUNNER_KNOWN_HOSTS: external.knownHosts, ORVLET_TEST_RUNNER_ORVLET_COMMAND: external.orvletCommand })) {
    assert.ok(value, `${name} is required with ORVLET_TEST_RUNNER_HOST`);
  }
  assert.ok(isAbsolute(external.path) && !external.path.split("/").includes(".."), "ORVLET_TEST_RUNNER_PATH is an absolute folder");
  assert.ok(Number.isInteger(external.port) && external.port > 0 && external.port < 65536, "ORVLET_TEST_RUNNER_PORT is a port");
  const orvletHome = `${external.path.replace(/\/$/u, "")}/home`;
  // Orvlet on the runner keeps all of its state in the scratch HOME inside the test folder.
  return {
    host: external.host, port: external.port, user: external.user, identityFile: external.identityFile, knownHosts: external.knownHosts,
    workspaceRoot: `${external.path.replace(/\/$/u, "")}/runs`, absoluteRoot: `${external.path.replace(/\/$/u, "")}/runs`,
    orvletCommand: `env HOME=${shQuote(orvletHome)} ${external.orvletCommand}`, orvletHome,
  };
}

before(async () => {
  if (!enabled) return;
  savedAgent = process.env.SSH_AUTH_SOCK;
  delete process.env.SSH_AUTH_SOCK;
  model = await startModel();
  home = await createTestHome(1, "orvlet-move-");
  env = { ...home.env };
  await writeFile(join(home.home, ".orvlet", "v2", "provider_config.json"), JSON.stringify(modelConfig(new URL(model.url), model.modelId)));
  runner = await prepareRunner();
  receipt.runner = external ? { kind: "external", host: runner.host, port: runner.port, user: runner.user } : { kind: "loopback sshd", user: runner.user };
  const runnerModelUrl = new URL(external?.modelUrl || model.url);
  await runnerOut(`mkdir -p ${shQuote(`${runner.orvletHome}/.orvlet/v2`)} ${shQuote(`${runner.orvletHome}/.orvlet/cli`)}`);
  await runnerOut(`cat > ${shQuote(`${runner.orvletHome}/.orvlet/v2/provider_config.json`)}`, JSON.stringify(modelConfig(runnerModelUrl, model.modelId)));
  await runnerOut(`cat > ${shQuote(`${runner.orvletHome}/.orvlet/cli/command-sandbox.json`)}`, JSON.stringify({ version: 1, default: { mode: "workspace-write", network: "off", autoApprove: true } }));
  const added = await runCli(
    ["runner", "add", "box", "--host", runner.host, "--port", String(runner.port), "--user", runner.user, "--identity-file", runner.identityFile, "--known-hosts-file", runner.knownHosts, "--orvlet-command", runner.orvletCommand, "--workspace-root", runner.workspaceRoot],
    { env, cwd: home.workspace },
  );
  assert.equal(added.code, 0, added.stderr);
});

after(async () => {
  if (!enabled) return;
  if (savedAgent !== undefined) process.env.SSH_AUTH_SOCK = savedAgent;
  await model?.close().catch(() => undefined);
  for (const step of teardown.reverse()) await step().catch(() => undefined);
  await sshd?.stop();
  await home?.cleanup();
  receipt.finishedAt = new Date().toISOString();
  if (ENV.ORVLET_TEST_MOVE_RECEIPT) await writeFile(ENV.ORVLET_TEST_MOVE_RECEIPT, `${JSON.stringify(receipt, null, 2)}\n`);
});

const sessionOf = (stdout: string) => (stdout.trim().split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line)).find((line) => line.type === "session") as { sessionId: string }).sessionId;

test("a task with uncommitted changes moves to a runner worktree, continues there, and moves back", { skip: !enabled, timeout: 1_200_000 }, async () => {
  const repo = home.workspace;
  await git(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "tracked.txt"), "one\n");
  await writeFile(join(repo, ".gitignore"), "*.log\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "first");
  await git(repo, "checkout", "-q", "-b", "feature");
  await writeFile(join(repo, "tracked.txt"), "one\nlocal change\n");
  await writeFile(join(repo, "staged.txt"), "staged\n");
  await git(repo, "add", "staged.txt");
  await writeFile(join(repo, "new.txt"), "untracked\n");
  await writeFile(join(repo, ".env"), "API_KEY=local-only\n");
  await writeFile(join(repo, "ignored.log"), "ignored\n");
  const base = (await git(repo, "rev-parse", "HEAD")).trim();
  const statusBefore = await git(repo, "status", "--porcelain");
  const indexBefore = await git(repo, "diff", "--cached", "--name-only");

  const localPrompt = model.real
    ? "Remember the codeword PAPAYA for later. Do not use any tools. Reply with one short sentence that repeats the codeword."
    : "Remember the codeword PAPAYA";
  fake?.script.push({ text: ["I will remember PAPAYA."] });
  const local = await runCli(["agent", "run", "--prompt", localPrompt, "--json"], { env, cwd: repo, timeoutMs: 600_000 });
  assert.equal(local.code, 0, local.stderr);
  const localSessionId = sessionOf(local.stdout);
  receipt.localTurn = { answers: model.answersSince(0) };

  // On the runner the agent changes a file and adds one, then answers.
  const runnerCommand = "echo runner change >> tracked.txt && echo from-runner > runner-new.txt";
  const nextStep = model.real
    ? `Your next step: call the Bash tool now with this exact command (it runs in the current folder): ${runnerCommand}\nDo not answer before the command has run. After it has run, reply with one short sentence that names the codeword from the earlier conversation.`
    : undefined;
  fake?.script.push(
    { toolCall: { id: "call_runner", name: "Bash", arguments: { command: `${runnerCommand} && git status --porcelain > runner-status.log`, description: "Change files on the runner" } } },
    { text: ["Continuing on the runner with PAPAYA."] },
  );
  const turnsBefore = model.mark();
  const moved = await runCli(["runner", "move", "box", "--session", localSessionId, "--cwd", repo, ...(nextStep ? ["--prompt", nextStep] : [])], { env, cwd: repo, timeoutMs: 900_000 });
  receipt.runnerTurn = { exitCode: moved.code, answers: model.answersSince(turnsBefore), stdoutTail: moved.stdout.trim().slice(-2000) };
  assert.equal(moved.code, 0, `${moved.stdout}\n${moved.stderr}`);
  const runnerRequests = model.requestsSince(turnsBefore);
  assert.ok(runnerRequests.length > 0, "the runner's agent asked the model");
  assert.match(runnerRequests[0]!, /Remember the codeword PAPAYA[\s\S]*PAPAYA/u, "the conversation reaches the runner task");
  assert.match(runnerRequests[0]!, /worktree on branch feature-[0-9a-f]{8} at the same commit/u);
  assert.match(moved.stdout, model.real ? /PAPAYA/u : /Continuing on the runner with PAPAYA\./u, "the runner's answer names the codeword from the earlier conversation");

  const moves = JSON.parse(await readFile(join(home.home, ".orvlet", "cli", "runner-moves.json"), "utf8")).moves as Array<Record<string, any>>;
  const move = moves.at(-1)!;
  const remoteCwd = move.runnerTask.cwd as string;
  assert.equal(move.source.sessionId, localSessionId);
  assert.equal(move.source.workspaceIdentity, repo);
  assert.equal(move.source.baseCommit, base);
  assert.equal(move.runnerTask.workspaceIdentity, `remote:ssh:${runner.host}:${runner.port}:${runner.user}:${remoteCwd}`);
  if (external) assert.ok(remoteCwd.endsWith(`/runs/project-${move.id.slice(0, 8)}`), remoteCwd);
  else assert.equal(remoteCwd, join(runner.absoluteRoot, `project-${move.id.slice(0, 8)}`));
  const sessions = JSON.parse(await readFile(join(home.home, ".orvlet", "cli", "runner-sessions.json"), "utf8")).sessions as Array<Record<string, string>>;
  assert.ok(sessions.some((entry) => entry.remoteSessionId === move.runnerTask.sessionId && entry.workspaceIdentity === move.runnerTask.workspaceIdentity && entry.fromSessionId === localSessionId));

  // The runner worktree: same base, its own branch, the uncommitted changes; no .env, no ignored file.
  assert.equal((await runnerGit(remoteCwd, "rev-parse", "HEAD")).trim(), base);
  assert.equal((await runnerGit(remoteCwd, "branch", "--show-current")).trim(), `feature-${move.id.slice(0, 8)}`);
  if (!model.real) {
    const runnerStatusAtStart = await runnerRead(`${remoteCwd}/runner-status.log`);
    assert.match(runnerStatusAtStart, /^ M tracked\.txt$/mu);
    assert.match(runnerStatusAtStart, /^\?\? new\.txt$/mu);
    assert.match(runnerStatusAtStart, /staged\.txt/u);
  }
  const runnerStatus = await runnerGit(remoteCwd, "status", "--porcelain");
  assert.match(runnerStatus, /^ M tracked\.txt$/mu);
  assert.match(runnerStatus, /^\?\? new\.txt$/mu);
  assert.match(runnerStatus, /^\?\? staged\.txt$/mu, "a staged file arrives unstaged");
  assert.ok(!(await runnerExists(`${remoteCwd}/.env`)), "a file that may contain secrets stays on this Mac");
  assert.ok(!(await runnerExists(`${remoteCwd}/ignored.log`)));
  const runnerTracked = await runnerRead(`${remoteCwd}/tracked.txt`);
  assert.equal(runnerTracked, "one\nlocal change\nrunner change\n", "the runner's agent changed the moved file");
  assert.equal(await runnerRead(`${remoteCwd}/runner-new.txt`), "from-runner\n");
  assert.ok(await runnerExists(`${runner.absoluteRoot}/.orvlet-repos`), "the runner keeps a repository per source repository");
  assert.equal(await runnerExists(`${runner.absoluteRoot}/.orvlet-moves/${move.id}.bundle`), false, "the uploaded bundle is removed");
  receipt.toRunner = {
    localSessionId, runnerSessionId: move.runnerTask.sessionId, runnerIdentity: move.runnerTask.workspaceIdentity, branch: move.runnerTask.branch, baseCommit: base,
    modelRequests: runnerRequests.length, transcriptReachedRunner: true, runnerStatus: runnerStatus.trim().split("\n"), runnerTracked, answer: moved.stdout.trim().slice(-2000),
  };

  // The user's checkout is unchanged.
  assert.equal((await git(repo, "rev-parse", "HEAD")).trim(), base);
  assert.equal(await git(repo, "status", "--porcelain"), statusBefore);
  assert.equal(await git(repo, "diff", "--cached", "--name-only"), indexBefore);
  assert.equal((await git(repo, "for-each-ref", "refs/orvlet")).trim(), "", "no move ref is left behind");

  // Back to this Mac.
  fake?.script.push({ text: ["Back on this Mac with PAPAYA."] });
  const backStep = model.real ? "Do not use any tools. Reply with one short sentence that names the codeword from the earlier conversation and the file the runner created." : undefined;
  const backTurns = model.mark();
  const back = await runCli(["runner", "move-back", "box", move.runnerTask.sessionId, ...(backStep ? ["--prompt", backStep] : [])], { env, cwd: repo, timeoutMs: 900_000 });
  receipt.backTurn = { exitCode: back.code, answers: model.answersSince(backTurns), stdoutTail: back.stdout.trim().slice(-2000) };
  assert.equal(back.code, 0, `${back.stdout}\n${back.stderr}`);
  assert.match(back.stdout, model.real ? /PAPAYA/u : /Back on this Mac with PAPAYA\./u);
  const localRequests = model.requestsSince(backTurns);
  const localRequest = localRequests.at(-1) ?? "";
  assert.match(localRequest, model.real ? /runner-new\.txt[\s\S]*PAPAYA|PAPAYA[\s\S]*runner-new\.txt/u : /Continuing on the runner with PAPAYA\./u, "the runner's conversation comes back");
  assert.match(localRequest, /moved here from the runner box/u);
  const returned = (JSON.parse(await readFile(join(home.home, ".orvlet", "cli", "runner-moves.json"), "utf8")).moves as Array<Record<string, any>>).at(-1)!.returned;
  assert.ok(returned, "the move records the returned task");
  const worktree = returned.cwd as string;
  assert.match(worktree, new RegExp(`${home.home.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}/\\.orvlet/worktrees/[0-9a-f]{16}/move-[0-9a-f]{12}$`, "u"));
  assert.equal(returned.workspaceIdentity, worktree);
  assert.equal(returned.branch, `feature-back-${move.id.slice(0, 8)}`);
  assert.equal((await git(worktree, "rev-parse", "HEAD")).trim(), base);
  assert.equal((await git(worktree, "branch", "--show-current")).trim(), returned.branch);
  assert.equal(await readFile(join(worktree, "tracked.txt"), "utf8"), "one\nlocal change\nrunner change\n");
  assert.equal(await readFile(join(worktree, "runner-new.txt"), "utf8"), "from-runner\n");
  assert.equal(await readFile(join(worktree, "new.txt"), "utf8"), "untracked\n");
  assert.ok(!existsSync(join(worktree, ".env")));
  // The managed worktree's metadata names the runner task it continues.
  const metaDir = join(worktree, "..", ".meta");
  const meta = JSON.parse(await readFile(join(metaDir, (await readdir(metaDir))[0]!), "utf8"));
  assert.deepEqual(meta.continuedFrom, { sessionId: move.runnerTask.sessionId, title: "Moved back from box", workspacePath: remoteCwd, workspaceIdentity: move.runnerTask.workspaceIdentity });
  assert.equal(meta.carriedChanges, true);
  assert.equal(meta.parentRepoRoot, repo);
  // The user's checkout is still unchanged, and the runner worktree is left as it is.
  assert.equal(await git(repo, "status", "--porcelain"), statusBefore);
  assert.equal((await git(repo, "branch", "--show-current")).trim(), "feature");
  assert.ok(await runnerExists(`${remoteCwd}/runner-new.txt`));
  receipt.back = {
    localSessionId: returned.sessionId, worktree: "<test home>/.orvlet/worktrees/<repoHash>/move-<id12>", branch: returned.branch, continuedFrom: { ...meta.continuedFrom, workspacePath: "<runner worktree>" },
    runnerConversationReturned: true, modelRequests: localRequests.length, answer: back.stdout.trim().slice(-2000),
  };

  const again = await runCli(["runner", "move-back", "box", move.runnerTask.sessionId], { env, cwd: repo });
  assert.equal(again.code, 1);
  assert.match(again.stderr, /already came back as session/u);
  const unknown = await runCli(["runner", "move-back", "box", "no-such-session"], { env, cwd: repo });
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /No recorded session no-such-session/u);
  receipt.refusals = { secondMoveBack: "already came back", unknownSession: "No recorded session" };
});
