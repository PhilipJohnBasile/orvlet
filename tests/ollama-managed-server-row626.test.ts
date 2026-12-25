// Row 626 (specs/ollama-server-limits-row-626.md): Main's Ollama server with chosen limits, driven
// against a scripted `ollama` executable on a free loopback port. The script records the
// environment it was started with, prints Ollama's "server config" startup line from that
// environment and serves GET /api/version, so these tests prove what reaches the process and what
// Orvlet reads back, without a real Ollama, a model or the network.
//
// Run with: pnpm exec tsx --test tests/ollama-managed-server-row626.test.ts
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { spawn } from "node:child_process";
import {
  readManagedOllamaParallelSlots,
  type OllamaManagedServerStatus,
} from "../packages/shared/src/ollama-managed-server.ts";
import { createOllamaManagedServer, type OllamaManagedServer } from "../packages/desktop/src/main/ollamaManagedServer.ts";
import {
  buildOllamaServerEnvironment,
  createLoginShellEnvironmentReader,
  resolveOllamaExecutable,
} from "../packages/desktop/src/main/ollamaManagedServerSetup.ts";

const FAKE_OLLAMA = String.raw`
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
const env = process.env;
if (process.argv[2] !== "serve") process.exit(2);
writeFileSync(env.OLLAMA_FAKE_PID_FILE, String(process.pid));
writeFileSync(env.OLLAMA_FAKE_ENV_FILE, JSON.stringify(env));
const mode = env.OLLAMA_FAKE_MODE ?? "normal";
// Like Ollama 0.3x, the configuration line also lists the proxy variables and the models folder.
process.stderr.write('time=2026-10-09T00:00:00Z level=INFO source=routes.go:1 msg="server config" env="map[HTTPS_PROXY:' + (env.HTTPS_PROXY ?? '') +
  ' HTTP_PROXY: NO_PROXY: OLLAMA_HOST:http://' + env.OLLAMA_HOST +
  ' OLLAMA_MAX_LOADED_MODELS:' + (env.OLLAMA_MAX_LOADED_MODELS ?? 0) + ' OLLAMA_MAX_QUEUE:' + (env.OLLAMA_MAX_QUEUE ?? 512) +
  ' OLLAMA_MODELS:' + (env.OLLAMA_MODELS ?? "/home/models") + ' OLLAMA_NUM_PARALLEL:' + (env.OLLAMA_NUM_PARALLEL ?? 1) + ']"\n');
if (mode === "exit-early") {
  if (env.HTTPS_PROXY) process.stderr.write("level=WARN msg=\"proxy check failed\" proxy=" + env.HTTPS_PROXY + "\n");
  process.stderr.write("Error: listen tcp " + env.OLLAMA_HOST + ": bind: address already in use\n");
  process.exit(1);
}
if (mode === "ignore-term") process.on("SIGTERM", () => {});
else process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
const listen = () => {
  const [host, port] = env.OLLAMA_HOST.split(":");
  createServer((request, response) => {
    if (request.url === "/api/version") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ version: "0.99.0-fake" }));
    } else {
      response.statusCode = 404;
      response.end();
    }
  }).listen(Number(port), host);
};
if (mode === "slow-ready") setTimeout(listen, 1_500);
else if (mode !== "never-ready") listen();
if (mode === "crash-after") setTimeout(() => process.exit(3), 400);
`;

interface Fixture {
  readonly directory: string;
  readonly port: number;
  readonly envFile: string;
  readonly pidFile: string;
  readonly statuses: OllamaManagedServerStatus[];
  readonly spawns: string[][];
  readonly server: OllamaManagedServer;
  /** What each environment read asked for ({ fresh } from Start and Refresh). */
  readonly environmentReads: Array<{ fresh: boolean } | undefined>;
  environment: NodeJS.ProcessEnv;
  /** Slows each environment read, to quit or occupy the port while a start is still checking. */
  environmentDelayMs: number;
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

async function fixture(t: TestContext, options: { mode?: string; stopTimeoutMs?: number; readyTimeoutMs?: number; environment?: NodeJS.ProcessEnv } = {}): Promise<Fixture> {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-ollama-626-"));
  const script = join(directory, "fake-ollama.mjs");
  await writeFile(script, FAKE_OLLAMA);
  const executable = join(directory, "ollama");
  await writeFile(executable, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  await chmod(executable, 0o755);
  const port = await freePort();
  const envFile = join(directory, "env.json");
  const pidFile = join(directory, "pid");
  const statuses: OllamaManagedServerStatus[] = [];
  const spawns: string[][] = [];
  const result: Fixture = {
    directory,
    port,
    envFile,
    pidFile,
    statuses,
    spawns,
    environmentReads: [],
    environmentDelayMs: 0,
    environment: {
      PATH: `${directory}:/usr/bin:/bin`,
      HOME: directory,
      OLLAMA_FAKE_MODE: options.mode ?? "normal",
      OLLAMA_FAKE_ENV_FILE: envFile,
      OLLAMA_FAKE_PID_FILE: pidFile,
      ...options.environment,
    },
    server: undefined as unknown as OllamaManagedServer,
  };
  const { spawn: realSpawn } = await import("node:child_process");
  const spawnProcess = ((file: string, args: readonly string[], spawnOptions: object) => {
    spawns.push([file, ...args]);
    return realSpawn(file, [...args], spawnOptions);
  }) as unknown as typeof spawn;
  (result as { server: OllamaManagedServer }).server = createOllamaManagedServer({
    logger: { info: () => {}, warn: () => {} },
    readEnvironment: async (request) => {
      result.environmentReads.push(request);
      if (result.environmentDelayMs > 0) await sleep(result.environmentDelayMs);
      return result.environment;
    },
    homeDirectory: directory,
    port,
    spawnProcess,
    onStatus: (status) => statuses.push(status),
    pollIntervalMs: 50,
    readyTimeoutMs: options.readyTimeoutMs ?? 10_000,
    stopTimeoutMs: options.stopTimeoutMs ?? 5_000,
  });
  t.after(async () => {
    await result.server.dispose();
    // Never leave a scripted server behind, even when a test failed half way.
    const pid = Number(await readFile(pidFile, "utf8").catch(() => "0"));
    if (pid > 0 && isAlive(pid)) process.kill(pid, "SIGKILL");
    await rm(directory, { recursive: true, force: true });
  });
  return result;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The states in order, with repeats (a second "running" once Ollama's configuration is read) folded. */
function stateSequence(statuses: readonly OllamaManagedServerStatus[]): string[] {
  return statuses.map((entry) => entry.state).filter((state, index, all) => state !== all[index - 1]);
}

async function pidOf(fixtureValue: Fixture): Promise<number> {
  return Number(await readFile(fixtureValue.pidFile, "utf8"));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until<T>(read: () => T | undefined, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("Timed out waiting for the expected state");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function exited(pid: number): Promise<void> {
  await until(() => (isAlive(pid) ? undefined : true));
}

test("Start passes the chosen limits, forces the loopback host and reads back what Ollama reports", async (t) => {
  const f = await fixture(t, {
    environment: {
      OLLAMA_HOST: "0.0.0.0:9999",
      OLLAMA_NUM_PARALLEL: "7",
      OLLAMA_MAX_QUEUE: "900",
      OLLAMA_MODELS: "/Volumes/Models/ollama",
      OLLAMA_KEEP_ALIVE: "30m",
      ELECTRON_RUN_AS_NODE: "1",
      ORVLET_INTERNAL_TOKEN: "secret",
      NODE_OPTIONS: "--inspect",
    },
  });

  const before = await f.server.status();
  assert.equal(before.state, "stopped");
  assert.equal(before.executablePath, join(f.directory, "ollama"));
  assert.deepEqual(before.inherited, { numParallel: 7, maxQueue: 900 }, "the user's own values are offered as defaults");

  const status = await f.server.start({ limits: { numParallel: 4, maxLoadedModels: 2, maxQueue: 16 } });
  assert.equal(status.state, "running");
  assert.equal(status.version, "0.99.0-fake");
  assert.deepEqual(status.limits, { numParallel: 4, maxLoadedModels: 2, maxQueue: 16 });
  assert.equal(status.baseUrl, `http://127.0.0.1:${f.port}`);
  assert.ok((status.pid ?? 0) > 0);

  const environment = JSON.parse(await readFile(f.envFile, "utf8")) as Record<string, string>;
  assert.equal(environment.OLLAMA_HOST, `127.0.0.1:${f.port}`, "an inherited 0.0.0.0 host never exposes the server");
  assert.equal(environment.OLLAMA_NUM_PARALLEL, "4");
  assert.equal(environment.OLLAMA_MAX_LOADED_MODELS, "2");
  assert.equal(environment.OLLAMA_MAX_QUEUE, "16");
  assert.equal(environment.OLLAMA_MODELS, "/Volumes/Models/ollama", "the user's other OLLAMA_* settings pass through");
  assert.equal(environment.OLLAMA_KEEP_ALIVE, "30m");
  for (const key of ["ELECTRON_RUN_AS_NODE", "ORVLET_INTERNAL_TOKEN", "NODE_OPTIONS"]) {
    assert.equal(environment[key], undefined, `${key} is not passed to Ollama`);
  }

  const reported = await until(() => f.statuses.find((entry) => entry.state === "running" && entry.reported)?.reported);
  assert.deepEqual(reported, { numParallel: 4, maxLoadedModels: 2, maxQueue: 16 }, "Ollama's own startup line confirms the limits");
  assert.deepEqual(
    f.statuses.map((entry) => entry.state).filter((state, index, all) => state !== all[index - 1]).slice(0, 2),
    ["starting", "running"],
  );
  const running = await f.server.status();
  assert.equal(running.logTail, undefined, "Ollama's output is not exposed while it runs");
  assert.deepEqual(readManagedOllamaParallelSlots(
    { ...running, baseUrl: "http://127.0.0.1:11434" },
    "http://127.0.0.1:11434/v1",
  )?.slots, 4, "Read from server fills the parallel limit Ollama reported");

  const pid = await pidOf(f);
  const stopped = await f.server.stop();
  assert.equal(stopped.state, "stopped");
  await exited(pid);
  assert.deepEqual(stopped.limits, { numParallel: 4, maxLoadedModels: 2, maxQueue: 16 }, "the last limits pre-fill the next start");
});

test("Change limits restarts Orvlet's own server; empty fields remove inherited limit variables", async (t) => {
  const f = await fixture(t, { environment: { OLLAMA_NUM_PARALLEL: "7", OLLAMA_MAX_LOADED_MODELS: "5" } });
  await f.server.start({ limits: { numParallel: 2 } });
  const firstPid = await pidOf(f);

  await assert.rejects(
    f.server.start({ limits: { numParallel: 3 } }),
    /already running\. Use Change limits/u,
    "a second start never runs a second server",
  );
  assert.equal(f.spawns.length, 1);

  const restarted = await f.server.start({ limits: {}, replaceRunning: true });
  assert.equal(restarted.state, "running");
  await exited(firstPid);
  assert.notEqual(await pidOf(f), firstPid);
  const environment = JSON.parse(await readFile(f.envFile, "utf8")) as Record<string, string>;
  assert.equal(environment.OLLAMA_NUM_PARALLEL, undefined, "an empty field leaves Ollama's own default, not the inherited 7");
  assert.equal(environment.OLLAMA_MAX_LOADED_MODELS, undefined);
  const reported = await until(() => (f.statuses.at(-1)?.reported ? f.statuses.at(-1)?.reported : undefined));
  assert.equal(reported.numParallel, 1, "the value Ollama reports for its default is shown as reported");
});

test("a server already on the port is never replaced and nothing is spawned", async (t) => {
  const f = await fixture(t);
  let answer: { status: number; body: string } = { status: 200, body: JSON.stringify({ version: "0.35.0" }) };
  const occupant: Server = createServer((_request, response) => {
    response.statusCode = answer.status;
    response.end(answer.body);
  });
  await new Promise<void>((resolve) => occupant.listen(f.port, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => occupant.close(() => resolve())));

  await assert.rejects(f.server.start({ limits: { numParallel: 4 } }), /An Ollama server \(version 0\.35\.0\) is already running at http:\/\/127\.0\.0\.1:\d+\. Quit it first/u);
  answer = { status: 404, body: "not here" };
  await assert.rejects(f.server.start({ limits: {} }), /Another program is using port \d+/u);
  assert.equal(f.spawns.length, 0);
  assert.equal((await f.server.status()).state, "stopped");
});

test("an early exit fails the start with Ollama's last output; nothing is retried", async (t) => {
  const f = await fixture(t, { mode: "exit-early" });
  await assert.rejects(f.server.start({ limits: { numParallel: 4 } }), /Ollama exited before it was ready \(exit code 1\)/u);
  const status = await f.server.status();
  assert.equal(status.state, "failed");
  assert.match(status.message ?? "", /exit code 1/u);
  assert.ok(status.logTail?.some((line) => line.includes("address already in use")), "the failure shows why");
  assert.equal(f.spawns.length, 1);
});

test("an unexpected exit after start is reported and not restarted", async (t) => {
  const f = await fixture(t, { mode: "crash-after" });
  await f.server.start({ limits: {} });
  const failed = await until(() => f.statuses.find((entry) => entry.state === "failed"));
  assert.match(failed.message ?? "", /Ollama stopped unexpectedly \(exit code 3\)/u);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(f.spawns.length, 1);
  assert.equal((await f.server.status()).state, "failed");
});

test("a server that never answers is stopped after the readiness timeout", async (t) => {
  const f = await fixture(t, { mode: "never-ready", readyTimeoutMs: 1_000 });
  await assert.rejects(f.server.start({ limits: {} }), /Ollama did not answer within 1 second\./u);
  await exited(await pidOf(f));
  const status = await f.server.status();
  assert.equal(status.state, "failed");
  assert.deepEqual(
    f.statuses.map((entry) => entry.state),
    ["starting", "failed"],
    "a start that gives up reports one failure, not a stop",
  );
});

test("Stop ends the process group with SIGKILL when SIGTERM is ignored", async (t) => {
  const f = await fixture(t, { mode: "ignore-term", stopTimeoutMs: 300 });
  await f.server.start({ limits: {} });
  const pid = await pidOf(f);
  const stopped = await f.server.stop();
  assert.equal(stopped.state, "stopped");
  await exited(pid);
});

test("quit stops the server and refuses later starts", async (t) => {
  const f = await fixture(t);
  await f.server.start({ limits: { numParallel: 2 } });
  const pid = await pidOf(f);
  await f.server.dispose();
  await exited(pid);
  await assert.rejects(f.server.start({ limits: {} }), /Orvlet is quitting/u);
});

test("invalid requests and a missing ollama command are refused before anything runs", async (t) => {
  const f = await fixture(t);
  for (const request of [{ limits: { numParallel: 0 } }, { limits: { numParallel: 65 } }, { limits: { maxQueue: 1.5 } }, { limits: { OLLAMA_HOST: "0.0.0.0" } }, null]) {
    await assert.rejects(f.server.start(request), /whole numbers within the shown ranges/u, JSON.stringify(request));
  }
  f.environment = { ...f.environment, PATH: "/nonexistent" };
  const missing = createOllamaManagedServer({
    logger: { info: () => {}, warn: () => {} },
    readEnvironment: async () => f.environment,
    homeDirectory: f.directory,
    port: f.port,
    isExecutable: async () => false,
  });
  assert.equal((await missing.status()).executablePath, undefined);
  await assert.rejects(missing.start({ limits: {} }), /The ollama command was not found/u);
  assert.equal(f.spawns.length, 0);
});

test("the ollama command is looked up in PATH, then Homebrew, /usr/local and the Ollama app", async () => {
  const order: string[] = [];
  const found = (available: string[]) => async (path: string) => {
    order.push(path);
    return available.includes(path);
  };
  const environment = { PATH: "relative/bin:/Users/me/.local/bin:/usr/bin" };
  assert.equal(await resolveOllamaExecutable(environment, "/Users/me", found(["/usr/bin/ollama", "/opt/homebrew/bin/ollama"])), "/usr/bin/ollama");
  assert.deepEqual(order, ["/Users/me/.local/bin/ollama", "/usr/bin/ollama"], "relative PATH entries are ignored");
  order.length = 0;
  assert.equal(
    await resolveOllamaExecutable(environment, "/Users/me", found(["/Users/me/Applications/Ollama.app/Contents/Resources/ollama"])),
    "/Users/me/Applications/Ollama.app/Contents/Resources/ollama",
  );
  assert.deepEqual(order, [
    "/Users/me/.local/bin/ollama",
    "/usr/bin/ollama",
    "/opt/homebrew/bin/ollama",
    "/usr/local/bin/ollama",
    "/Applications/Ollama.app/Contents/Resources/ollama",
    "/Users/me/Applications/Ollama.app/Contents/Resources/ollama",
  ]);
});

test("the server environment is an allowlist with Orvlet's host and only the limits the user set", () => {
  const environment = buildOllamaServerEnvironment(
    { PATH: "/usr/bin", LANG: "en_US.UTF-8", OLLAMA_MAX_QUEUE: "99", OLLAMA_ORIGINS: "app://*", SSH_AUTH_SOCK: "/tmp/agent", ELECTRON_NO_ASAR: "1" },
    { numParallel: 8 },
    { host: "127.0.0.1", port: 11434, homeDirectory: "/Users/me" },
  );
  assert.deepEqual(environment, {
    PATH: "/usr/bin",
    LANG: "en_US.UTF-8",
    HOME: "/Users/me",
    OLLAMA_ORIGINS: "app://*",
    OLLAMA_HOST: "127.0.0.1:11434",
    OLLAMA_NUM_PARALLEL: "8",
  });
});

/* ---------------------------------------------------------------- reviewer findings (row 626 rework) */

test("quit while a start is still checking leaves no server and spawns nothing", async (t) => {
  const f = await fixture(t);
  f.environmentDelayMs = 300;
  const outcome = f.server.start({ limits: { numParallel: 2 } }).then(
    (status) => `started (${status.state})`,
    (error: Error) => error.message,
  );
  await sleep(50);
  await f.server.dispose();
  assert.match(await outcome, /Orvlet is quitting/u, "the start in progress gives up");
  assert.equal(f.spawns.length, 0, "no ollama serve is spawned after quit began");
  assert.ok(!f.statuses.some((entry) => entry.state === "running"), "running is never reported after quit");
  assert.notEqual((await f.server.status()).state, "running");
});

test("quit during Change limits stops the old server and starts no new one", async (t) => {
  const f = await fixture(t);
  await f.server.start({ limits: { numParallel: 2 } });
  const firstPid = await pidOf(f);
  f.environmentDelayMs = 300;
  const outcome = f.server.start({ limits: { numParallel: 3 }, replaceRunning: true }).then(
    (status) => `restarted (${status.state})`,
    (error: Error) => error.message,
  );
  await until(() => (f.statuses.some((entry) => entry.state === "stopping") ? true : undefined));
  await f.server.dispose();
  assert.match(await outcome, /Orvlet is quitting/u);
  await exited(firstPid);
  assert.equal(f.spawns.length, 1, "the restart never spawns a second server");
  assert.equal((await f.server.status()).state, "stopped");
});

test("quit while Ollama is starting stops it before it answers", async (t) => {
  const f = await fixture(t, { mode: "slow-ready" });
  const outcome = f.server.start({ limits: {} }).then(
    (status) => `started (${status.state})`,
    (error: Error) => error.message,
  );
  await until(() => (f.statuses.some((entry) => entry.state === "starting") ? true : undefined));
  // The scripted server writes its pid first thing, long before it answers.
  let pid = 0;
  for (let attempt = 0; attempt < 100 && pid === 0; attempt += 1) {
    pid = Number(await readFile(f.pidFile, "utf8").catch(() => "0"));
    if (pid === 0) await sleep(20);
  }
  assert.ok(pid > 0, "the server process was spawned");
  await f.server.dispose();
  assert.match(await outcome, /Orvlet is quitting/u);
  await exited(pid);
  assert.ok(!f.statuses.some((entry) => entry.state === "running"));
  assert.equal((await f.server.status()).state, "stopped");
});

test("Change limits reports stopping, starting and running without a stop in between", async (t) => {
  const f = await fixture(t);
  await f.server.start({ limits: { numParallel: 2 } });
  f.statuses.length = 0;
  await f.server.start({ limits: { numParallel: 3 }, replaceRunning: true });
  assert.deepEqual(stateSequence(f.statuses), ["stopping", "starting", "running"]);
});

test("a Change limits whose new server exits reports the failure with Ollama's output", async (t) => {
  const f = await fixture(t);
  await f.server.start({ limits: { numParallel: 2 } });
  f.statuses.length = 0;
  f.environment = { ...f.environment, OLLAMA_FAKE_MODE: "exit-early" };
  await assert.rejects(f.server.start({ limits: { numParallel: 3 }, replaceRunning: true }), /Ollama exited before it was ready \(exit code 1\)/u);
  assert.deepEqual(stateSequence(f.statuses), ["stopping", "starting", "failed"], "the sequence the Local models page receives");
  const failed = f.statuses.at(-1)!;
  assert.match(failed.message ?? "", /exit code 1/u);
  assert.ok(failed.logTail?.some((line) => line.includes("address already in use")));
});

test("a Change limits that cannot start again after stopping the old server reports why", async (t) => {
  const f = await fixture(t);
  await f.server.start({ limits: { numParallel: 2 } });
  const firstPid = await pidOf(f);
  f.environmentDelayMs = 400;
  const outcome = f.server.start({ limits: { numParallel: 3 }, replaceRunning: true }).then(
    () => "restarted",
    (error: Error) => error.message,
  );
  await exited(firstPid);
  // Another program takes the port while Orvlet is between the two servers.
  const occupant: Server = createServer((_request, response) => {
    response.statusCode = 404;
    response.end("not ollama");
  });
  await new Promise<void>((resolve) => occupant.listen(f.port, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => occupant.close(() => resolve())));
  assert.match(await outcome, /Another program is using port \d+/u);
  const status = await f.server.status();
  assert.equal(status.state, "failed", "the old server is gone, so the page must not show it as stopped on purpose");
  assert.match(status.message ?? "", /Another program is using port/u);
  assert.equal(f.spawns.length, 1);
});

test("Ollama's output kept for a failure never holds its configuration line or URL credentials", async (t) => {
  const f = await fixture(t, {
    mode: "exit-early",
    environment: {
      HTTPS_PROXY: "http://proxyuser:proxysecret@proxy.example:3128",
      OLLAMA_MODELS: "/Users/someone/private-models",
    },
  });
  await assert.rejects(f.server.start({ limits: { numParallel: 4 } }), /exit code 1/u);
  const status = await f.server.status();
  const tail = (status.logTail ?? []).join("\n");
  assert.match(tail, /address already in use/u, "the reason for the failure is still shown");
  assert.doesNotMatch(tail, /server config|private-models/u, "Ollama's configuration line is not kept");
  assert.doesNotMatch(tail, /proxyuser|proxysecret/u, "credentials in a URL are hidden");
  assert.match(tail, /proxy=http:\/\/\*\*\*@proxy\.example:3128/u);
  assert.doesNotMatch(JSON.stringify(f.statuses), /proxysecret|private-models/u, "nothing private is broadcast to windows");
});

test("Start and Refresh read the user's environment again; other status reads may reuse it", async (t) => {
  const f = await fixture(t);
  await f.server.status();
  await f.server.status({ refreshEnvironment: true });
  await f.server.start({ limits: {} });
  assert.deepEqual(f.environmentReads, [{ fresh: false }, { fresh: true }, { fresh: true }]);
  for (const request of [{ refreshEnvironment: "yes" }, { refreshEnvironment: true, path: "/tmp" }, 42]) {
    await assert.rejects(f.server.status(request), /Invalid Ollama server status request/u, JSON.stringify(request));
  }
});

test("the login-shell environment is cached between reads, re-read when asked, and a failed read is not kept", async () => {
  let clock = 1_000_000;
  let captures = 0;
  let snapshot: Record<string, string> | null = { OLLAMA_NUM_PARALLEL: "3", PATH: "/shell/bin" };
  let gate: Promise<void> | undefined;
  const read = createLoginShellEnvironmentReader({
    capture: async () => {
      captures += 1;
      if (gate) await gate;
      return snapshot;
    },
    base: () => ({ PATH: "/usr/bin", HOME: "/Users/me" }),
    now: () => clock,
  });
  assert.deepEqual(await read({ fresh: false }), { PATH: "/shell/bin", HOME: "/Users/me", OLLAMA_NUM_PARALLEL: "3" });
  assert.equal(captures, 1);
  await read({ fresh: false });
  assert.equal(captures, 1, "a plain status read reuses the captured environment");
  clock += 1_000;
  await read({ fresh: true });
  assert.equal(captures, 1, "a capture from the last few seconds counts as fresh");
  clock += 10_000;
  snapshot = { OLLAMA_NUM_PARALLEL: "5" };
  assert.equal((await read({ fresh: true })).OLLAMA_NUM_PARALLEL, "5", "edits to shell files are picked up on Refresh");
  assert.equal(captures, 2);
  clock += 10_000;
  snapshot = null;
  assert.deepEqual(await read({ fresh: true }), { PATH: "/usr/bin", HOME: "/Users/me" }, "a failed capture falls back to Main's own");
  assert.equal(captures, 3);
  snapshot = { OLLAMA_MAX_QUEUE: "9" };
  assert.equal((await read({ fresh: false })).OLLAMA_MAX_QUEUE, "9", "the failure was not cached");
  assert.equal(captures, 4);

  // Two reads at once share one capture.
  clock += 10_000;
  let open!: () => void;
  gate = new Promise<void>((resolve) => (open = resolve));
  const both = Promise.all([read({ fresh: true }), read({ fresh: true })]);
  await sleep(10);
  open();
  await both;
  assert.equal(captures, 5);
});
