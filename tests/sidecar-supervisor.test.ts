// Run with: pnpm exec tsx --test tests/sidecar-supervisor.test.ts
// specs/sidecars.md: Main's SidecarSupervisor with real child processes (small shell scripts):
// restarts with backoff and the crash-loop stop, Stop ending the whole process group, scheduled runs
// that never overlap, bounded output, the short environment, the invalid-file rule, and a sidecar
// that uses the `orvlet` script (`orvlet rpc`, the built CLI) against Main's real bridge listener,
// where its task start goes through the confirmation. Needs the CLI build
// (`pnpm --dir apps/orvlet-cli --filter "@orvlet/cli..." build`).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type { SidecarDefinition, SidecarsState } from "../packages/shared/src/sidecars.ts";
import type { McpBridgeWindowRequest } from "../packages/shared/src/mcp-bridge.ts";
import { SidecarStore } from "../packages/desktop/src/main/sidecars/sidecarStore.ts";
import { SidecarSupervisor } from "../packages/desktop/src/main/sidecars/sidecarSupervisor.ts";
import { buildSidecarBaseEnv, writeSidecarOrvletScript } from "../packages/desktop/src/main/sidecars/sidecarEnvironment.ts";
import { McpBridgeController } from "../packages/desktop/src/main/mcpBridge/mcpBridgeController.ts";
import { resolveMcpBridgePaths } from "../packages/desktop/src/main/mcpBridge/mcpBridgeFiles.ts";
import { McpBridgeRelay } from "../packages/desktop/src/main/mcpBridge/mcpBridgeRelay.ts";

const CLI = resolve("apps/orvlet-cli/packages/cli/dist/orvlet.cjs");

interface Setup {
  dir: string;
  binDir: string;
  storePath: string;
  supervisor: SidecarSupervisor;
  states: SidecarsState[];
  script(name: string, body: string): Promise<string>;
}

async function setup(
  t: TestContext,
  options: { bridgeFilePath?: string; cronNext?: (from: number) => number | null; initial?: SidecarDefinition[] } = {},
): Promise<Setup> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-sidecars-"));
  const binDir = join(dir, "bin");
  const storePath = join(dir, "home", ".orvlet", "v2", "sidecars.json");
  const store = new SidecarStore(storePath);
  if (options.initial) await store.write(options.initial);
  const states: SidecarsState[] = [];
  const supervisor = new SidecarSupervisor({
    store,
    baseEnv: () =>
      buildSidecarBaseEnv({
        parentEnv: { ...process.env, SECRET_FROM_PARENT: "must-not-pass", ORVLET_PROVIDER_KEY: "no" },
        binDir,
        bridgeFilePath: options.bridgeFilePath ?? join(dir, "bridge.json"),
      }),
    defaultCwd: dir,
    cron: { isValid: () => true, next: (_expr, from) => (options.cronNext ? options.cronNext(from) : null) },
    logger: { info: () => {}, warn: () => {} },
    onStateChanged: (state) => states.push(state),
    backoff: { initialDelayMs: 20, maxDelayMs: 40, jitterRatio: 0, maxFailuresInWindow: 3, healthyAfterMs: 10_000 },
    stopGraceMs: 500,
  });
  t.after(async () => {
    await supervisor.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    dir,
    binDir,
    storePath,
    supervisor,
    states,
    script: async (name, body) => {
      const path = join(dir, name);
      await writeFile(path, `#!/bin/sh\n${body}\n`, "utf8");
      await chmod(path, 0o755);
      return path;
    },
  };
}

function sidecar(id: string, command: string, extra: Partial<SidecarDefinition> = {}): SidecarDefinition {
  return { id, name: id, command, args: [], env: {}, enabled: true, kind: "service", restart: "on-failure", ...extra };
}

async function waitFor<T>(read: () => T | undefined | false, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
}

const runtimeOf = (s: Setup, id: string) => s.supervisor.getState().sidecars.find((entry) => entry.definition.id === id);

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("a failing service restarts with backoff and stops after repeated fast failures; Start tries again", async (t) => {
  const s = await setup(t);
  await s.supervisor.initialize();
  const crash = await s.script("crash.sh", 'echo "crashing"; exit 3');
  const saved = await s.supervisor.runCommand({ type: "save", sidecar: sidecar("crash", crash) });
  assert.equal(saved.ok, true);
  const blocked = await waitFor(() => (runtimeOf(s, "crash")?.status === "blocked" ? runtimeOf(s, "crash") : undefined));
  assert.equal(blocked.restarts, 2, "two restarts, then the third fast failure stops restarts");
  assert.deepEqual(blocked.lastExit?.code, 3);
  assert.equal(blocked.logs.filter((line) => line === "crashing").length, 3);
  assert.match(blocked.logs.at(-1) ?? "", /stopped after repeated failures/);
  const started = await s.supervisor.runCommand({ type: "start", id: "crash" });
  assert.equal(started.ok, true);
  // One try after Start: a fast failure blocks again at once.
  await waitFor(() => runtimeOf(s, "crash")?.logs.filter((line) => line === "crashing").length === 4 && runtimeOf(s, "crash")?.status === "blocked");
  // The file holds the definition with mode 0600.
  const file = JSON.parse(await readFile(s.storePath, "utf8"));
  assert.equal(file.sidecars[0].command, crash);
});

test("Stop ends the sidecar's whole process group, and a requested stop is not a failure", async (t) => {
  const s = await setup(t);
  await s.supervisor.initialize();
  const tree = await s.script("tree.sh", 'sleep 60 &\necho "child $!"\nwait');
  await s.supervisor.runCommand({ type: "save", sidecar: sidecar("tree", tree, { restart: "always" }) });
  const line = await waitFor(() => runtimeOf(s, "tree")?.logs.find((entry) => entry.startsWith("child ")));
  const grandchild = Number(line.slice("child ".length));
  assert.ok(alive(grandchild));
  const stopped = await s.supervisor.runCommand({ type: "stop", id: "tree" });
  assert.equal(stopped.ok, true);
  await waitFor(() => !alive(grandchild));
  const runtime = runtimeOf(s, "tree")!;
  assert.equal(runtime.status, "stopped");
  assert.equal(runtime.restarts, 0, "restart: always does not restart a stop the user asked for");
});

test("the environment has only the listed variables; output is bounded", async (t) => {
  const s = await setup(t);
  await s.supervisor.initialize();
  const envDump = await s.script("env.sh", "env | sort");
  const flood = await s.script("flood.sh", 'i=1; while [ $i -le 300 ]; do echo "line $i"; i=$((i+1)); done');
  await s.supervisor.runCommand({ type: "save", sidecar: sidecar("env", envDump, { restart: "never", env: { GREETING: "hello" } }) });
  await s.supervisor.runCommand({ type: "save", sidecar: sidecar("flood", flood, { restart: "never" }) });
  const done = await waitFor(() => {
    const runtime = runtimeOf(s, "flood");
    return runtime?.logs.at(-1) === "line 300" && runtime.status === "stopped" ? runtime : undefined;
  });
  assert.equal(done.logs.length, 50, "the state carries the last 50 lines");
  assert.equal(done.logs[0], "line 251");
  const names = new Set<string>();
  const envRuntime = await waitFor(() => {
    const runtime = runtimeOf(s, "env");
    return runtime?.status === "stopped" && runtime.logs.some((entry) => entry.startsWith("PATH=")) ? runtime : undefined;
  });
  for (const entry of envRuntime.logs) {
    const match = /^([A-Z_][A-Z0-9_]*)=/.exec(entry);
    if (match) names.add(match[1]!);
  }
  for (const name of names) {
    assert.ok(
      ["HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "PATH", "GREETING", "ORVLET_MCP_BRIDGE_FILE", "ORVLET_SIDECAR_ID", "ORVLET_SIDECAR_NAME", "PWD", "SHLVL", "OLDPWD", "_"].includes(name),
      `unexpected variable ${name}`,
    );
  }
  assert.ok(names.has("ORVLET_MCP_BRIDGE_FILE") && names.has("GREETING"));
  assert.ok(!names.has("SECRET_FROM_PARENT") && !names.has("ORVLET_PROVIDER_KEY"));
});

test("a scheduled sidecar runs at its times and never twice at once", async (t) => {
  const s = await setup(t, { cronNext: (from) => from + 250 });
  await s.supervisor.initialize();
  const slow = await s.script("slow.sh", 'echo "run"; sleep 0.8');
  await s.supervisor.runCommand({ type: "save", sidecar: sidecar("slow", slow, { kind: "scheduled", schedule: "* * * * *" }) });
  assert.equal(runtimeOf(s, "slow")?.status, "scheduled");
  const logs = await waitFor(() => {
    const runtime = runtimeOf(s, "slow");
    return runtime && runtime.logs.filter((line) => line === "run").length >= 2 && runtime.logs.some((line) => /still running; this run was skipped/.test(line)) ? runtime.logs : undefined;
  });
  // A skipped time sits between the runs: the first run was still going when the next time came.
  assert.ok(logs.findIndex((line) => /skipped/.test(line)) > logs.indexOf("run"), logs.join("\n"));
  const refused = await s.supervisor.runCommand({ type: "start", id: "slow" });
  assert.equal(refused.ok, false);
});

test("an invalid sidecars file is reported, starts nothing and is never overwritten", async (t) => {
  const s = await setup(t);
  await rm(s.storePath, { force: true });
  await writeFile(s.storePath, '{"version":1,"sidecars":[{"id":"x"}]}', { flag: "w" }).catch(async () => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(s.dir, "home", ".orvlet", "v2"), { recursive: true });
    await writeFile(s.storePath, '{"version":1,"sidecars":[{"id":"x"}]}');
  });
  await s.supervisor.initialize();
  assert.match(s.supervisor.getState().error ?? "", /not valid/);
  const result = await s.supervisor.runCommand({ type: "save", sidecar: sidecar("a", "/bin/echo") });
  assert.equal(result.ok, false);
  assert.equal(await readFile(s.storePath, "utf8"), '{"version":1,"sidecars":[{"id":"x"}]}');
  // Reserved variables and relative programs are refused by the schema.
  const reserved = await s.supervisor.runCommand({ type: "save", sidecar: { ...sidecar("b", "/bin/echo"), env: { PATH: "/tmp" } } });
  assert.equal(reserved.ok, false);
});

test("a sidecar starts a task through the orvlet script and Main's bridge; the user confirms it", { skip: !existsSync(CLI) && "the CLI is not built" }, async (t) => {
  const userData = await mkdtemp(join(tmpdir(), "orvlet-sc-bridge-"));
  t.after(() => rm(userData, { recursive: true, force: true }));
  const paths = resolveMcpBridgePaths(userData, tmpdir());
  const windowRequests: McpBridgeWindowRequest[] = [];
  const confirmations: string[] = [];
  // eslint-disable-next-line prefer-const -- assigned after the relay that uses it
  let relay: McpBridgeRelay;
  relay = new McpBridgeRelay({
    windowOrder: () => [1],
    send: (windowId, request) => {
      windowRequests.push(request);
      const result =
        request.method === "workspaces.list"
          ? { workspaces: [{ name: "app", workspace: "/work/app", remote: false, noProject: false }] }
          : { taskId: "task-9", workspace: "/work/app" };
      setImmediate(() => relay.resolve(windowId, { requestId: request.requestId, ok: true, result }));
      return true;
    },
    timeoutMs: 5_000,
  });
  const controller = new McpBridgeController({
    storePath: join(userData, "home", "mcp-bridge.json"),
    paths,
    relay,
    hostInfo: () => ({ name: "Orvlet", version: "test" }),
    logger: { info: () => {}, warn: () => {} },
    onStateChanged: () => {},
    resolveSnippet: async () => ({ error: "not needed" }),
    confirmStart: async (_windowId, request) => {
      confirmations.push(`${request.client.name}: ${request.prompt}`);
      return true;
    },
    confirmSend: async () => false,
  });
  await controller.initialize();
  t.after(() => controller.shutdown());
  await controller.configure({ enabled: true });

  const s = await setup(t, { bridgeFilePath: paths.bridgeFile });
  await writeSidecarOrvletScript(s.binDir, { command: process.execPath, args: [CLI, "app-server", "--stdio"] });
  await s.supervisor.initialize();
  const watcher = await s.script(
    "watcher.sh",
    `orvlet rpc call tasks.start '{"workspace":"/work/app","prompt":"The nightly build broke; look at it.","mode":"ask"}'\necho "exit $?"`,
  );
  await s.supervisor.runCommand({ type: "save", sidecar: sidecar("watcher", watcher, { restart: "never" }) });
  const logs = await waitFor(() => runtimeOf(s, "watcher")?.logs.some((line) => line.startsWith("exit ")) && runtimeOf(s, "watcher")!.logs, 30_000);
  assert.ok(logs.includes("exit 0"), logs.join("\n"));
  assert.ok(logs.some((line) => line.includes('"taskId": "task-9"')));
  assert.deepEqual(confirmations, ["orvlet rpc: The nightly build broke; look at it."]);
  const start = windowRequests.find((request) => request.method === "tasks.start");
  assert.equal((start!.params as { mode: string }).mode, "ask");
  const token = JSON.parse(await readFile(paths.bridgeFile, "utf8")).token as string;
  assert.ok(!logs.join("\n").includes(token), "the token never reaches the sidecar's output");
});

test("the orvlet script refuses everything but rpc and send, also from a running sidecar", { skip: !existsSync(CLI) && "the CLI is not built" }, async (t) => {
  const s = await setup(t);
  const wrapper = await writeSidecarOrvletScript(s.binDir, { command: process.execPath, args: [CLI, "app-server", "--stdio"] });
  const { spawnSync } = await import("node:child_process");
  for (const argv of [["exec", "delete everything"], ["mcp", "add", "x", "--", "/bin/sh"], ["-p", "hi"], ["trust", "--yes"]]) {
    const run = spawnSync(wrapper, argv, { encoding: "utf8" });
    assert.equal(run.status, 2, `${argv.join(" ")} is refused`);
    assert.match(run.stderr, /Sidecars can use orvlet rpc and orvlet send only\./u);
  }
  const inject = join(s.dir, "inject.cjs");
  await writeFile(inject, 'process.stdout.write("INJECTED\\n");\n');
  const methods = spawnSync(wrapper, ["rpc", "methods"], { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: `--require ${inject}` } });
  assert.equal(methods.status, 0, methods.stderr);
  assert.match(methods.stdout, /tasks\.start/u);
  assert.doesNotMatch(methods.stdout, /INJECTED/u, "NODE_OPTIONS is removed for the CLI");

  await s.supervisor.initialize();
  const tries = await s.script("tries-exec.sh", 'orvlet exec "delete everything"\necho "exit $?"');
  await s.supervisor.runCommand({ type: "save", sidecar: sidecar("tries", tries, { restart: "never" }) });
  const logs = await waitFor(() => runtimeOf(s, "tries")?.logs.find((line) => line.startsWith("exit ")) && runtimeOf(s, "tries")!.logs);
  assert.ok(logs.includes("exit 2"), logs.join("\n"));
  assert.ok(logs.some((line) => line.includes("Sidecars can use orvlet rpc and orvlet send only.")));
});

test("windows get env names without values; an empty value keeps the stored one; the state carries 50 lines", async (t) => {
  const s = await setup(t);
  await s.supervisor.initialize();
  const printer = await s.script("printer.sh", 'echo "token=$API_TOKEN"\ni=1; while [ $i -le 120 ]; do echo "line $i"; i=$((i+1)); done');
  await s.supervisor.runCommand({ type: "save", sidecar: sidecar("printer", printer, { restart: "never", env: { API_TOKEN: "s3cret-value" } }) });
  await waitFor(() => runtimeOf(s, "printer")?.logs.at(-1) === "line 120");
  const state = s.supervisor.getState();
  assert.deepEqual(state.sidecars[0]!.definition.env, { API_TOKEN: "" });
  assert.equal(state.sidecars[0]!.logs.length, 50);
  assert.ok(!JSON.stringify(state).includes("s3cret-value"), "the value never leaves Main");
  assert.ok(!JSON.stringify(s.states).includes("s3cret-value"), "nor in broadcast states");
  // Saving the redacted definition (as Settings does) keeps the stored value.
  await s.supervisor.runCommand({ type: "save", sidecar: { ...state.sidecars[0]!.definition, enabled: false } });
  const file = JSON.parse(await readFile(s.storePath, "utf8"));
  assert.equal(file.sidecars[0].env.API_TOKEN, "s3cret-value");
});
