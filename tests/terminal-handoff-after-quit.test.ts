// Run with: pnpm exec tsx --test tests/terminal-handoff-after-quit.test.ts
// Row 367 (specs/terminal-handoff-after-quit.md): a task handed to the terminal keeps running in the
// real terminal host after its Local Host quits, and a later Local Host restores it. Real pieces: the
// Orvlet protocol agent (lease grant/bind/inspect/release over `session/terminalHandoff`), the real
// terminal host process with a real PTY, the Local Host terminal and handoff services. The terminal
// program is a stand-in (a shell that execs `sleep`), so no model turn runs inside it.
//
// Two Local Host lifetimes:
//   1. grant, start the program in the terminal host, bind the lease to its process; the granting
//      runtime then counts as exited (its pid in the lease is replaced by a dead one, as after a quit)
//      before the program claims: no other runtime may load or grant the task.
//   2. a new Local Host lists the terminal host, validates the exact task, handoff id and live owner
//      through the runtime (no token), restores the handoff, refuses forged/stale entries, and Take
//      back control stops that program and releases the lease. A restored handoff whose program exits
//      by itself is handed back on the next list.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";
import type { TerminalProgramLaunch } from "../packages/services/src/terminal/terminal.ts";
import { probeTerminalHost, type TerminalHostLauncher } from "../packages/services/src/terminal/terminalHost/terminalHostClient.ts";
import { createTerminalService } from "../packages/services/src/terminal/terminalService.ts";
import type { ISettingService } from "../packages/services/src/setting/setting.ts";
import { createTerminalHandoffService, type TerminalHandoffPorts } from "../packages/services/src/terminalHandoff/terminalHandoffService.ts";
import { SESSION_HANDOFF_TOKEN_ENV } from "../packages/shared/src/terminal-handoff.ts";
import {
  claimSessionDriverLeaseForLoad,
  readSessionDriverLease,
  SessionDrivenElsewhereError,
} from "../apps/orvlet-cli/packages/bootstrap/src/app/session-driver-lease.ts";
import { runOrvletProtocolAgent } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const MAIN = fileURLToPath(new URL("../packages/services/src/terminal/terminalHost/terminalHostMain.ts", import.meta.url));
const LAUNCHER: TerminalHostLauncher = {
  command: process.execPath,
  env: { TSX_TSCONFIG_PATH: fileURLToPath(new URL("../packages/ui/tsconfig.json", import.meta.url)) },
  args: ["--import", import.meta.resolve("tsx"), MAIN, "--orvlet-terminal-host"],
};

type Message = Record<string, unknown> & { id?: number | string; method?: string; error?: { message?: string } };

/** The Local Host side of the runtime's stdio protocol. */
class RuntimeClient {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly clientId = randomUUID();
  private buffer = "";
  private nextId = 1;
  private readonly waiting = new Map<number | string, (message: Message) => void>();
  constructor() {
    this.output.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let index: number;
      while ((index = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line) as Message;
        if (typeof message.method === "string") {
          if (message.id !== undefined) {
            const result = message.method === "session/requestRuntimePreferences" ? { nativeSearchEnhancementsEnabled: false } : {};
            this.input.write(`${JSON.stringify({ id: message.id, result })}\n`);
          }
          continue;
        }
        if (message.id === undefined || message.id === null) continue;
        this.waiting.get(message.id)?.(message);
        this.waiting.delete(message.id);
      }
    });
  }
  call(method: string, params?: unknown): Promise<Message> {
    const id = this.nextId++;
    const response = new Promise<Message>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`${method} got no response`)), 20_000);
      this.waiting.set(id, (message) => {
        clearTimeout(timer);
        done(message);
      });
    });
    this.input.write(`${JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) })}\n`);
    return response;
  }
  async handoff<T>(params: Record<string, unknown>): Promise<T> {
    const response = await this.call("session/terminalHandoff", params);
    if (response.error) throw new Error(String(response.error.message));
    return response.result as T;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor<T>(probe: () => T | Promise<T>, label: string, timeoutMs = 10_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value as NonNullable<T>;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function deadPid(): Promise<number> {
  const child = spawn("/usr/bin/true");
  const pid = child.pid!;
  await new Promise((done) => child.once("exit", done));
  return pid;
}

let model: FakeModel;
let home: AcpHome;
let scratch: string;
const hostPids = new Set<number>();

before(async () => {
  model = await startFakeModel([{ text: ["First reply."] }, { text: ["Second reply."] }]);
  home = await createAcpHome(model.port);
  await mkdir("/private/tmp/claude-501", { recursive: true });
  scratch = await mkdtemp("/private/tmp/claude-501/thq-");
  await chmod(scratch, 0o700);
});

after(async () => {
  for (const pid of hostPids) if (alive(pid)) process.kill(pid, "SIGKILL");
  await model.close();
  await rm(scratch, { recursive: true, force: true });
  await home.cleanup().catch(() => undefined);
});

test("a detached task handoff survives its Local Host and is restored and taken back by the next one", { timeout: 180_000 }, async () => {
  const runtime = new RuntimeClient();
  const agent = runOrvletProtocolAgent({
    cwd: home.workspace,
    env: home.env,
    input: runtime.input,
    output: runtime.output,
    presentationSurface: "desktop",
    version: "test",
  });
  const leaseOptions = { storeDirectory: join(home.home, ".orvlet") };
  const hostDir = join(scratch, "host");
  await mkdir(hostDir, { mode: 0o700 });
  const tui = join(scratch, "orvlet-tui");
  await writeFile(tui, '#!/bin/sh\necho $$ > "$ORVLET_TEST_PID_DIR/$2.pid"\nprintf "TUI ready for %s\\r\\n" "$2"\nexec sleep 120\n');
  await chmod(tui, 0o700);
  const settingService = {
    get: async () => ({ terminalKeepRunningAfterQuit: true, terminalShellIntegration: false, terminalInheritSystemProfile: false }),
  } as unknown as ISettingService;
  const ports = (terminals: { current: ReturnType<typeof createTerminalService> | null }): TerminalHandoffPorts => ({
    grant: (target) => runtime.handoff({ op: "grant", sessionId: target.sessionId }),
    release: (target) => runtime.handoff({ op: "release", sessionId: target.sessionId, token: target.token }),
    bind: (target) =>
      runtime.handoff({ op: "bind", sessionId: target.sessionId, token: target.token, handoffId: target.handoffId, ownerPid: target.ownerPid }),
    inspect: (target) => runtime.handoff({ op: "inspect", sessionId: target.sessionId, handoffId: target.handoffId, ownerPid: target.ownerPid }),
    releaseRecovered: (target) =>
      runtime.handoff({ op: "releaseRecovered", sessionId: target.sessionId, handoffId: target.handoffId, ownerPid: target.ownerPid }),
    listDetached: async () => (await terminals.current?.listDetachedHandoffs()) ?? [],
    stopDetached: async (id) => {
      await terminals.current?.stopDetachedHandoff(id);
    },
    resolveProgram: (_target, taskId) => ({ file: tui, args: ["--resume", taskId], env: {} }),
    baseEnv: () => ({ PATH: "/usr/bin:/bin", HOME: scratch, TERM: "xterm-256color", ORVLET_TEST_PID_DIR: scratch }),
    stopTerminal: async (terminalId) => {
      await terminals.current?.dispose({ id: terminalId });
    },
    createId: () => randomUUID(),
  });

  try {
    const created = await runtime.call("v4/command", {
      commandId: randomUUID(),
      clientId: runtime.clientId,
      sessionId: null,
      type: "createSession",
      payload: { workspaceId: home.workspace, config: { mode: "yolo" } },
      issuedAt: Date.now(),
    });
    const taskId = ((created.result as { result: { sessionId: string } }).result).sessionId;
    await runtime.call("v4/command", {
      commandId: randomUUID(),
      clientId: runtime.clientId,
      sessionId: taskId,
      type: "sendText",
      payload: { text: "Say something" },
      issuedAt: Date.now(),
    });
    await waitFor(async () => {
      const response = await runtime.call("session/messages", { sessionId: taskId });
      return JSON.stringify(response.result ?? "").includes("First reply.");
    }, "the first turn", 30_000);

    // ---- Local Host lifetime 1 -------------------------------------------------------------------
    const terminals1: { current: ReturnType<typeof createTerminalService> | null } = { current: null };
    const handoff1 = createTerminalHandoffService(ports(terminals1));
    let launchToken = "";
    terminals1.current = createTerminalService({
      settingService,
      persistentHost: { dir: hostDir, launcher: LAUNCHER, limits: { emptyExitMs: 60_000 } },
      takeHandoffLaunch: (handoffId) => {
        const launch: TerminalProgramLaunch | null = handoff1.takeLaunch(handoffId);
        launchToken = String(launch?.env?.[SESSION_HANDOFF_TOKEN_ENV] ?? "");
        return launch;
      },
    });
    const entry = await handoff1.begin({ workspacePath: home.workspace, taskId });
    await terminals1.current.create({ cols: 80, rows: 24, cwd: home.workspace, workspaceKey: home.workspace, handoffId: entry.handoffId });
    const probe = await probeTerminalHost(hostDir);
    assert.ok(probe, "the terminal host runs");
    hostPids.add(probe.hostPid);
    probe.close();
    const tuiPid = await waitFor(async () => Number(await readFile(join(scratch, `${taskId}.pid`), "utf8").catch(() => "")) || 0, "program start");
    const bound = await waitFor(async () => {
      const lease = await readSessionDriverLease(leaseOptions, taskId);
      return lease?.ownerPid === tuiPid ? lease : null;
    }, "lease bound to the program");
    assert.equal(bound.handoffId, entry.handoffId);
    assert.equal(bound.claimedByPid, undefined, "the program has not claimed yet");

    // Quit: the Local Host goes away and the granting runtime counts as exited before the claim.
    handoff1.disposeAll();
    terminals1.current.disposeAll();
    const leasePath = join(leaseOptions.storeDirectory, "session-drivers", `${taskId}.json`);
    const lease = JSON.parse(await readFile(leasePath, "utf8")) as Record<string, unknown>;
    await writeFile(leasePath, JSON.stringify({ ...lease, grantedByPid: await deadPid() }), { mode: 0o600 });
    assert.ok(alive(tuiPid), "the program keeps running after its Local Host quit");
    await assert.rejects(
      claimSessionDriverLeaseForLoad(leaseOptions, taskId, undefined),
      SessionDrivenElsewhereError,
      "no other runtime loads the task while the bound program runs",
    );
    await assert.rejects(runtime.handoff({ op: "grant", sessionId: taskId }), /already open in a terminal/u);

    // The program now claims with its token (as the TUI does on start), still the same process.
    const claim = await claimSessionDriverLeaseForLoad({ ...leaseOptions, pid: tuiPid }, taskId, launchToken);
    assert.ok(claim);

    // Forged and stale detached sessions next to the real one.
    const client = await probeTerminalHost(hostDir);
    assert.ok(client);
    const forged = await client.createHandoff({
      workspaceKey: home.workspace,
      cwd: home.workspace,
      cols: 80,
      rows: 24,
      shell: tui,
      args: ["--resume", taskId],
      env: { PATH: "/usr/bin:/bin", ORVLET_TEST_PID_DIR: join(scratch, "forged") },
      handoff: { taskId, handoffId: "forged-handoff" },
    });
    const noLease = await client.createHandoff({
      workspaceKey: home.workspace,
      cwd: home.workspace,
      cols: 80,
      rows: 24,
      shell: tui,
      args: ["--resume", "task-without-lease"],
      env: { PATH: "/usr/bin:/bin", ORVLET_TEST_PID_DIR: join(scratch, "nolease") },
      handoff: { taskId: "task-without-lease", handoffId: "handoff-x" },
    });
    client.close();

    // ---- Local Host lifetime 2 -------------------------------------------------------------------
    const terminals2: { current: ReturnType<typeof createTerminalService> | null } = { current: null };
    terminals2.current = createTerminalService({
      settingService,
      persistentHost: { dir: hostDir, launcher: LAUNCHER, limits: { emptyExitMs: 60_000 } },
    });
    const handoff2 = createTerminalHandoffService(ports(terminals2));
    const restored = await handoff2.list();
    assert.deepEqual(
      restored.map((item) => ({ taskId: item.taskId, handoffId: item.handoffId, state: item.state, workspacePath: item.workspacePath })),
      [{ taskId, handoffId: entry.handoffId, state: "active", workspacePath: home.workspace }],
      "only the exact owned handoff is restored; the forged and lease-less sessions are not",
    );
    assert.equal(JSON.stringify(restored).includes(launchToken), false, "no token reaches the restored entry");
    await assert.rejects(handoff2.begin({ workspacePath: home.workspace, taskId }), /already open in a terminal/u);

    // Take back control: the exact program is stopped and the lease released without the token.
    const takenBack = await handoff2.takeBack({ workspacePath: home.workspace, taskId });
    assert.equal(takenBack, null);
    assert.equal(alive(tuiPid), false, "the restored program was stopped");
    assert.equal(await readSessionDriverLease(leaseOptions, taskId), null, "the lease is released");
    assert.deepEqual(await handoff2.list(), []);
    const remaining = (await terminals2.current.listDetachedHandoffs()).map((session) => session.hostSessionId).sort();
    assert.deepEqual(remaining, [forged.id, noLease.id].sort(), "Take back control ended only its own program");

    // The desktop drives the task again.
    const resumed = await runtime.call("session/resume", { sessionId: taskId, workspace: { workspacePath: home.workspace, workspaceKey: home.workspace } });
    assert.equal(resumed.error, undefined, JSON.stringify(resumed.error));

    // A restored handoff whose program exits by itself is handed back on the next list.
    const entry3 = await handoff2.begin({ workspacePath: home.workspace, taskId });
    terminals2.current.disposeAll();
    terminals2.current = createTerminalService({
      settingService,
      persistentHost: { dir: hostDir, launcher: LAUNCHER, limits: { emptyExitMs: 60_000 } },
      takeHandoffLaunch: (handoffId) => handoff2.takeLaunch(handoffId),
    });
    await terminals2.current.create({ cols: 80, rows: 24, cwd: home.workspace, workspaceKey: home.workspace, handoffId: entry3.handoffId });
    const tuiPid3 = await waitFor(async () => {
      const value = Number(await readFile(join(scratch, `${taskId}.pid`), "utf8").catch(() => ""));
      return value && value !== tuiPid ? value : 0;
    }, "second program start");
    await waitFor(async () => (await readSessionDriverLease(leaseOptions, taskId))?.ownerPid === tuiPid3, "second bind");
    handoff2.disposeAll();
    terminals2.current.disposeAll();
    const terminals3: { current: ReturnType<typeof createTerminalService> | null } = {
      current: createTerminalService({ settingService, persistentHost: { dir: hostDir, launcher: LAUNCHER, limits: { emptyExitMs: 60_000 } } }),
    };
    const handoff3 = createTerminalHandoffService(ports(terminals3));
    assert.equal((await handoff3.list()).length, 1, "restored after another restart");
    process.kill(tuiPid3, "SIGKILL");
    await waitFor(() => !alive(tuiPid3), "program exit");
    await waitFor(async () => (await handoff3.list()).length === 0, "handed back after the program exited");
    assert.equal(await readSessionDriverLease(leaseOptions, taskId), null);
    handoff3.disposeAll();
    terminals3.current?.disposeAll();
  } finally {
    const client = await probeTerminalHost(hostDir).catch(() => null);
    if (client) {
      await client.killAll().catch(() => undefined);
      client.close();
    }
    runtime.input.end();
    await agent.catch(() => undefined);
  }
});

// The real Orvlet CLI TUI (apps/orvlet-cli/packages/cli/dist/orvlet.cjs, built from this source) as
// the handed-off program: a turn the user started in the terminal finishes while no Local Host is
// running (the scripted model answers only after the first Local Host quit), and after a restart the
// restored handoff is taken back and the desktop runtime shows that turn.
const CLI = fileURLToPath(new URL("../apps/orvlet-cli/packages/cli/dist/orvlet.cjs", import.meta.url));

test("a turn started in the terminal TUI completes while Orvlet is closed and is visible after take back", { timeout: 240_000 }, async (t) => {
  const { existsSync } = await import("node:fs");
  if (!existsSync(CLI)) {
    t.skip("build apps/orvlet-cli first (dist/orvlet.cjs)");
    return;
  }
  const { createServer } = await import("node:http");
  // A gated model: the turn whose prompt holds the marker is answered only after `openGate()`.
  let openGate!: () => void;
  const gate = new Promise<void>((done) => (openGate = done));
  const gatedPrompts: string[] = [];
  let answeredAfterGate = 0;
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { tools?: unknown[]; stream?: boolean; messages?: unknown[] };
      const base = { id: "fixture", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
      const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
      const prompt = JSON.stringify(body.messages ?? []);
      let text = offersTools ? "Desktop reply." : "Fixture title";
      if (offersTools && prompt.includes("AFTER_QUIT_MARKER")) {
        gatedPrompts.push(prompt);
        await gate;
        answeredAfterGate += 1;
        text = "Reply finished while Orvlet was closed.";
      }
      if (!body.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
      response.end("data: [DONE]\n\n");
    })();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  const tuiHome = await createAcpHome(port);
  await mkdir(join(tuiHome.home, ".orvlet", "cli"), { recursive: true });
  await writeFile(join(tuiHome.home, ".orvlet", "cli", "tui.json"), JSON.stringify({ version: 1, terminalTitle: [], notifications: { method: "bell", when: "unfocused" }, markdownGraphics: { mode: "off" } }));
  await writeFile(join(tuiHome.home, ".orvlet", "v2", "setting.json"), JSON.stringify({ memoryEnabled: false }));
  const runtime = new RuntimeClient();
  const agent = runOrvletProtocolAgent({ cwd: tuiHome.workspace, env: tuiHome.env, input: runtime.input, output: runtime.output, presentationSurface: "desktop", version: "test" });
  const leaseOptions = { storeDirectory: join(tuiHome.home, ".orvlet") };
  const hostDir = join(scratch, "host-tui");
  await mkdir(hostDir, { mode: 0o700 });
  const settingService = {
    get: async () => ({ terminalKeepRunningAfterQuit: true, terminalShellIntegration: false, terminalInheritSystemProfile: false }),
  } as unknown as ISettingService;
  const tuiEnv = {
    ...Object.fromEntries(Object.entries(tuiHome.env).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
    TERM: "xterm-256color",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    NO_COLOR: "1",
    ORVLET_ENV: "test",
    ORVLET_HERDR_REPORT: "off",
    ORVLET_MCP_BRIDGE_FILE: join(tuiHome.home, "no-bridge", "bridge.json"),
    ORVLET_TEST_KEYCHAIN_DIR: join(tuiHome.home, "test-keychain"),
  };
  const ports = (terminals: { current: ReturnType<typeof createTerminalService> | null }): TerminalHandoffPorts => ({
    grant: (target) => runtime.handoff({ op: "grant", sessionId: target.sessionId }),
    release: (target) => runtime.handoff({ op: "release", sessionId: target.sessionId, token: target.token }),
    bind: (target) => runtime.handoff({ op: "bind", sessionId: target.sessionId, token: target.token, handoffId: target.handoffId, ownerPid: target.ownerPid }),
    inspect: (target) => runtime.handoff({ op: "inspect", sessionId: target.sessionId, handoffId: target.handoffId, ownerPid: target.ownerPid }),
    releaseRecovered: (target) => runtime.handoff({ op: "releaseRecovered", sessionId: target.sessionId, handoffId: target.handoffId, ownerPid: target.ownerPid }),
    listDetached: async () => (await terminals.current?.listDetachedHandoffs()) ?? [],
    stopDetached: async (id) => {
      await terminals.current?.stopDetachedHandoff(id);
    },
    resolveProgram: (_target, taskId) => ({ file: process.execPath, args: [CLI, "--mode", "build", "--resume", taskId], env: {} }),
    baseEnv: () => tuiEnv,
    stopTerminal: async (terminalId) => {
      await terminals.current?.dispose({ id: terminalId });
    },
    createId: () => randomUUID(),
  });
  try {
    const created = await runtime.call("v4/command", { commandId: randomUUID(), clientId: runtime.clientId, sessionId: null, type: "createSession", payload: { workspaceId: tuiHome.workspace, config: { mode: "build" } }, issuedAt: Date.now() });
    const taskId = (created.result as { result: { sessionId: string } }).result.sessionId;
    await runtime.call("v4/command", { commandId: randomUUID(), clientId: runtime.clientId, sessionId: taskId, type: "sendText", payload: { text: "Start in the desktop" }, issuedAt: Date.now() });
    await waitFor(async () => JSON.stringify((await runtime.call("session/messages", { sessionId: taskId })).result ?? "").includes("Desktop reply."), "desktop turn", 30_000);

    const terminals1: { current: ReturnType<typeof createTerminalService> | null } = { current: null };
    const handoff1 = createTerminalHandoffService(ports(terminals1));
    terminals1.current = createTerminalService({
      settingService,
      persistentHost: { dir: hostDir, launcher: LAUNCHER, limits: { emptyExitMs: 60_000 } },
      takeHandoffLaunch: (handoffId) => handoff1.takeLaunch(handoffId),
    });
    const entry = await handoff1.begin({ workspacePath: tuiHome.workspace, taskId });
    const terminal = await terminals1.current.create({ cols: 110, rows: 34, cwd: tuiHome.workspace, workspaceKey: tuiHome.workspace, handoffId: entry.handoffId });
    let screen = "";
    terminals1.current.onDynamicData(terminal.id)((chunk) => (screen += chunk));
    const claimed = await waitFor(async () => {
      const lease = await readSessionDriverLease(leaseOptions, taskId);
      return lease?.claimedByPid && lease.ownerPid ? lease : null;
    }, "the TUI claimed its lease", 60_000);
    assert.equal(claimed.claimedByPid, claimed.ownerPid, "the TUI process itself drives the task");
    const tuiPid = claimed.ownerPid!;
    // eslint-disable-next-line no-control-regex
    const plain = () => screen.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu, "").replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "");
    await waitFor(() => /Type a prompt/u.test(plain()), "the TUI is ready for a prompt", 60_000).catch(() => {
      throw new Error(`TUI screen: ${plain().slice(-3000)}`);
    });
    // The user types a prompt in the TUI; the model holds the answer.
    await terminals1.current.write({ id: terminal.id, data: "\u0015" });
    await terminals1.current.write({ id: terminal.id, data: "Continue AFTER_QUIT_MARKER\r" });
    await waitFor(() => gatedPrompts.length > 0, "the TUI turn reached the model", 30_000).catch(() => {
      throw new Error(`TUI screen: ${plain().slice(-3000)}`);
    });

    // Orvlet quits: the Local Host services go away. The model answers only now.
    handoff1.disposeAll();
    terminals1.current.disposeAll();
    openGate();
    assert.ok(alive(tuiPid), "the TUI keeps running after the Local Host quit");
    await waitFor(() => answeredAfterGate > 0, "the gated answer was sent after the quit");
    // Give the TUI's runtime time to persist the finished turn while no Local Host runs.
    await new Promise((done) => setTimeout(done, 3_000));
    assert.ok(alive(tuiPid), "the TUI still drives the task");

    // Restart: a new Local Host restores the handoff; Take back control ends the TUI and releases.
    const terminals2: { current: ReturnType<typeof createTerminalService> | null } = {
      current: createTerminalService({ settingService, persistentHost: { dir: hostDir, launcher: LAUNCHER, limits: { emptyExitMs: 60_000 } } }),
    };
    const handoff2 = createTerminalHandoffService(ports(terminals2));
    assert.deepEqual((await handoff2.list()).map((item) => [item.taskId, item.handoffId, item.state]), [[taskId, entry.handoffId, "active"]]);
    assert.equal(await handoff2.takeBack({ workspacePath: tuiHome.workspace, taskId }), null);
    assert.equal(alive(tuiPid), false);
    assert.equal(await readSessionDriverLease(leaseOptions, taskId), null);
    const resumed = await runtime.call("session/resume", { sessionId: taskId, workspace: { workspacePath: tuiHome.workspace, workspaceKey: tuiHome.workspace } });
    assert.equal(resumed.error, undefined, JSON.stringify(resumed.error));
    const messages = JSON.stringify((await runtime.call("session/messages", { sessionId: taskId })).result ?? "");
    assert.match(messages, /Continue AFTER_QUIT_MARKER/u, "the TUI's prompt is in the task");
    assert.match(messages, /Reply finished while Orvlet was closed\./u, "the answer that arrived after quit is in the task");
    handoff2.disposeAll();
    terminals2.current?.disposeAll();
  } finally {
    const client = await probeTerminalHost(hostDir).catch(() => null);
    if (client) {
      await client.killAll().catch(() => undefined);
      client.close();
    }
    openGate();
    runtime.input.end();
    await agent.catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await tuiHome.cleanup().catch(() => undefined);
  }
});
