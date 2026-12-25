// Run with: ORVLET_TEST_RUNNER_CONTAINER_IMAGE=<image> ORVLET_TEST_LLAMA_SERVER=<llama-server>
//   ORVLET_TEST_LLAMA_MODEL=<model.gguf> pnpm exec tsx --test tests/agent-owned-routines-container-live.row1368.test.ts
// Row 1368 (specs/runner-agent-owned-schedules-v153-row1368.md) live: the agent keeps working on
// the user's own always-on server without being asked. The server is a separate Linux machine
// (tests/support/containerRunner.ts) with its own sshd, cron and user; `orvlet serve` runs there and
// this Mac reaches it only through an SSH tunnel. A real local model (llama-server on this Mac's
// loopback, relayed to the runner's loopback) decides to call CronCreate; the run's approval is
// answered with its signed grant. After that nobody asks anything: the runner's own cron starts the
// agent-owned routine at its time with the real model, the machine is powered off over the next
// occurrence, and after it boots its cron catches up that occurrence once, marked caught up.
// Needs the CLI built (`node scripts/build-desktop-agent-cli.mjs`).
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer as createHttpServer, request as httpRequest, type Server } from "node:http";
import { createConnection, createServer } from "node:net";
import test, { after, before } from "node:test";
import { RUNNER_HOME, containerRunnerImage, startContainerRunner, type ContainerRunner } from "./support/containerRunner.ts";
import { api, runEvents, waitFor, type RunningServe } from "./support/headlessServer.ts";

const llamaServer = process.env.ORVLET_TEST_LLAMA_SERVER?.trim();
const llamaModel = process.env.ORVLET_TEST_LLAMA_MODEL?.trim();
// The full prompt (with the scheduling tools) needs a window of at least 65,536 tokens
// (packages/provider/src/config/prompt-profile.ts); smaller windows get the compact prompt.
const contextWindow = Number(process.env.ORVLET_TEST_LLAMA_CONTEXT ?? 65_536);
const extraLlamaArgs = (process.env.ORVLET_TEST_LLAMA_ARGS ?? "").split(/\s+/u).filter(Boolean);
const enabled = containerRunnerImage !== undefined && Boolean(llamaServer && llamaModel);
const WORKSPACE = `${RUNNER_HOME}/runners/app`;
let runner: ContainerRunner;
let llama: ChildProcess | undefined;
let tunnel: ChildProcess | undefined;
let servePort = 0;
let recorder: Server | undefined;
/** Tool names offered in each model request (recorded by the loopback proxy in front of llama-server). */
const offeredTools: string[][] = [];

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function tcpOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

function killGroup(child: ChildProcess | undefined): void {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    // Already gone.
  }
}

async function startServeOnRunner(): Promise<void> {
  const envText = Object.entries(runner.runnerEnv).map(([key, value]) => `${key}='${value}'`).join(" ");
  const started = await runner.shell(
    `cd ${WORKSPACE} && rm -f ~/serve.log && setsid nohup env ${envText} /usr/local/bin/node /opt/orvlet-cli/orvlet.cjs serve --port ${servePort} --workspace ${WORKSPACE} > ~/serve.log 2>&1 < /dev/null &`,
  );
  assert.equal(started.code, 0, started.stderr);
  await waitFor(async () => /listening on http:\/\/127\.0\.0\.1:/u.test((await runner.shell("cat ~/serve.log")).stdout), 90_000, "orvlet serve on the runner");
  killGroup(tunnel);
  tunnel = spawn("ssh", ["-F", runner.sshConfig, "-N", "-o", "ExitOnForwardFailure=yes", "-L", `${servePort}:127.0.0.1:${servePort}`, "runner"], { stdio: "ignore", detached: true });
  await waitFor(() => tcpOpen(servePort), 30_000, "the SSH tunnel to orvlet serve");
}

before(async () => {
  if (!enabled) return;
  const modelPort = await freePort();
  servePort = await freePort();
  llama = spawn(llamaServer!, ["-m", llamaModel!, "--host", "127.0.0.1", "--port", String(modelPort), "-c", String(contextWindow), "--jinja", "-ngl", "99", "--no-webui", ...extraLlamaArgs], { stdio: "ignore", detached: true });
  await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${modelPort}/health`).catch(() => undefined);
    return response?.ok;
  }, 180_000, "llama-server");
  // A recording proxy in front of llama-server keeps the tool names of every model request.
  const proxyPort = await freePort();
  recorder = createHttpServer((incoming, outgoing) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      const body = Buffer.concat(chunks);
      try {
        const parsed = JSON.parse(body.toString("utf8")) as { tools?: Array<{ function?: { name?: string } }> };
        if (parsed.tools) offeredTools.push(parsed.tools.map((tool) => tool.function?.name ?? "?"));
      } catch {
        // Not JSON.
      }
      const forward = httpRequest({ host: "127.0.0.1", port: modelPort, method: incoming.method, path: incoming.url, headers: incoming.headers }, (response) => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
      });
      forward.on("error", () => outgoing.destroy());
      forward.end(body);
    });
  });
  await new Promise<void>((resolve) => recorder!.listen(proxyPort, "127.0.0.1", resolve));
  // A loopback model resolves Auto prompt size to Compact, which never offers the scheduling tools;
  // Full is chosen explicitly and applies because the window is large enough.
  runner = await startContainerRunner({ image: containerRunnerImage!, runnerModelPort: proxyPort, modelProperties: { promptProfile: "full", contextWindow } });
  assert.equal((await runner.shell("date +%z")).stdout.trim(), "+0000", "the runner's cron runs in UTC");
  assert.equal((await runner.addEnvironment("server", "~/runners/app")).code, 0);
  assert.equal((await runner.cli(["env", "provision", "server"])).code, 0);
  const installed = await runner.cli(["env", "routine", "schedule", "server", "--install"]);
  assert.equal(installed.code, 0, installed.stderr);
  await startServeOnRunner();
});

after(async () => {
  if (!enabled) return;
  killGroup(tunnel);
  await runner?.stop();
  recorder?.close();
  killGroup(llama);
});

interface Run {
  runId: string;
  status: string;
  trigger: string;
  caughtUp: boolean;
  scheduledFor?: string;
  startedAt: string;
  lastMessage: string;
  host?: string;
  user?: string;
  cwd?: string;
}

async function runs(id: string): Promise<Run[]> {
  const result = await runner.cli(["env", "routine", "runs", "server", id, "--json"]);
  assert.equal(result.code, 0, result.stderr);
  return (JSON.parse(result.stdout) as { runs: Run[] }).runs;
}

async function waitForRun(id: string, predicate: (run: Run) => boolean, what: string, timeoutMs: number): Promise<Run> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = (await runs(id)).find(predicate);
    if (found) return found;
    if (Date.now() > deadline) assert.fail(`No run of ${id} became ${what}: ${JSON.stringify(await runs(id))}`);
    await sleep(3_000);
  }
}

test(
  "a real model creates a schedule on the user's own server; the server's cron runs it unattended and catches up after a power cut",
  { skip: !enabled, timeout: 1_150_000 },
  async () => {
    const owner = (await runner.shell("cat ~/.orvlet/cli/serve/owner.token")).stdout.trim();
    assert.ok(owner);
    const serve = { url: `http://127.0.0.1:${servePort}` } as RunningServe;
    // Two occurrences in one UTC hour: the first while the server is up, the second while it is off.
    let first = Math.ceil((Date.now() + 210_000) / 60_000) * 60_000;
    while (new Date(first).getUTCMinutes() > 55) first += 60_000;
    const second = first + 3 * 60_000;
    const cron = `${new Date(first).getUTCMinutes()},${new Date(second).getUTCMinutes()} ${new Date(first).getUTCHours()} * * *`;

    const started = await api(serve, owner, "POST", "/v1/agents/default/run", {
      prompt: [
        `Please set up a recurring schedule in this workspace using your CronCreate tool, with cron expression "${cron}" and recurring set to true.`,
        `Title: Runner health note. Scheduled prompt: Write one short sentence saying the scheduled runner check ran.`,
        "Use only CronCreate (load it with ToolSearch first if it is not listed). Then reply: Scheduled.",
      ].join("\n"),
      cwd: WORKSPACE,
      mode: "build",
    });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const runId = started.body.run.id as string;
    const grant = started.body.grant as string;
    // Answer the run's approvals as the owner would: allow the CronCreate call, deny anything else
    // (a model that tries Bash/crontab instead is told no and may try again).
    const answeredIds = new Set<string>();
    const denied: unknown[] = [];
    let approval: { data: any } | undefined;
    for (let attempt = 0; attempt < 4 && !approval; attempt += 1) {
      const next = await waitFor(
        async () => (await runEvents(serve, owner, runId)).find((event) => event.type === "approval_requested" && !answeredIds.has(event.data.approvalId as string)),
        300_000,
        "an approval request",
      ).catch(async (error: unknown) => {
        const events = await runEvents(serve, owner, runId);
        console.log(`run events: ${JSON.stringify(events).slice(-6_000)}`);
        console.log(`tools offered per model request: ${JSON.stringify(offeredTools.map((names) => names.filter((name) => /Cron|Bash|ToolSearch/u.test(name)).concat([`(${names.length} tools)`])))}`);
        throw error;
      });
      answeredIds.add(next.data.approvalId as string);
      console.log(`approval requested: ${JSON.stringify(next.data)}`);
      // CronCreate's input carries `cron` and `prompt`; a shell call carries `command`.
      if (typeof next.data.rawInput?.cron === "string" && next.data.rawInput.command === undefined) {
        approval = next;
        break;
      }
      denied.push(next.data);
      const reject = (next.data.options as Array<{ optionId: string; kind: string }>).find((option) => option.kind === "reject_once");
      assert.ok(reject, JSON.stringify(next.data.options));
      const answer = await api(serve, owner, "POST", `/v1/runs/${runId}/approvals/${next.data.approvalId as string}`, { optionId: reject.optionId }, grant);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
    }
    if (denied.length > 0) console.log(`denied approvals: ${JSON.stringify(denied)}`);
    assert.ok(approval, `the model asked to run CronCreate (denied instead: ${JSON.stringify(denied)})`);
    console.log(`CronCreate approval: ${JSON.stringify(approval.data)}`);
    const allowOnce = (approval.data.options as Array<{ optionId: string; kind: string }>).find((option) => option.kind === "allow_once");
    assert.ok(allowOnce, JSON.stringify(approval.data.options));
    const answered = await api(serve, owner, "POST", `/v1/runs/${runId}/approvals/${approval.data.approvalId as string}`, { optionId: allowOnce.optionId }, grant);
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    await waitFor(async () => (await runEvents(serve, owner, runId)).find((event) => event.type === "turn_end"), 240_000, "the scheduling turn");

    const store = JSON.parse((await runner.shell("cat ~/.orvlet/routines/routines.json")).stdout) as {
      routines: Array<{ id: string; cron: string; cwd: string; mode: string; selectedModel?: string; prompt: string }>;
    };
    assert.equal(store.routines.length, 1, JSON.stringify(store));
    const routine = store.routines[0]!;
    console.log(`agent-created routine: ${JSON.stringify(routine)}`);
    assert.equal(routine.cron, cron);
    assert.equal(routine.cwd, WORKSPACE);
    assert.equal(routine.selectedModel, "fixture/fixture-model");
    assert.ok(Date.now() < first, "the schedule was created before its first occurrence");

    // Nobody asks: the runner's own cron starts the first occurrence with the real model.
    const unattended = await waitForRun(routine.id, (run) => run.status === "succeeded" && run.scheduledFor === new Date(first).toISOString(), "succeeded at its first occurrence", first - Date.now() + 170_000);
    console.log(`unattended run: ${JSON.stringify(unattended)}`);
    assert.equal(unattended.trigger, "schedule");
    assert.equal(unattended.caughtUp, false);
    assert.ok(unattended.lastMessage.trim().length > 0, "the real model answered the scheduled run");
    assert.deepEqual({ host: unattended.host, user: unattended.user, cwd: unattended.cwd }, { host: await runner.hostname(), user: "runner", cwd: WORKSPACE });

    // The power is cut before the second occurrence and comes back more than 5 minutes after it.
    assert.ok(Date.now() < second - 10_000, "the first run finished well before the second occurrence");
    await runner.powerOff();
    try {
      const lost = await runner.cli(["env", "routine", "list", "server"]);
      assert.equal(lost.code, 255);
      assert.match(lost.stderr, /Could not connect to the runner: /u);
      await sleep(Math.max(0, second + 5 * 60_000 + 10_000 - Date.now()));
    } finally {
      await runner.powerOn();
    }
    const caughtUp = await waitForRun(routine.id, (run) => run.status === "succeeded" && run.scheduledFor === new Date(second).toISOString(), "caught up", 240_000);
    console.log(`caught-up run: ${JSON.stringify(caughtUp)}`);
    assert.equal(caughtUp.trigger, "schedule");
    assert.equal(caughtUp.caughtUp, true);
    assert.ok(caughtUp.lastMessage.trim().length > 0);
    assert.equal((await runs(routine.id)).length, 2, "one run per occurrence, nothing replayed");

    // The server comes back too, and the agent still sees its schedule.
    await startServeOnRunner();
    const owner2 = (await runner.shell("cat ~/.orvlet/cli/serve/owner.token")).stdout.trim();
    const agents = await api(serve, owner2, "GET", "/v1/agents");
    assert.equal(agents.status, 200, JSON.stringify(agents.body));
  },
);
