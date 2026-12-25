// specs/persistent-terminals.md: the detached terminal host with real node-pty shells.
// Run under the process-count watchdog:
//   pnpm exec tsx --test packages/services/test/terminalHost.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import {
  connectOrStartTerminalHost as connectOrStartTerminalHostImpl,
  probeTerminalHost as probeTerminalHostImpl,
  type TerminalHostClient,
  type TerminalHostLauncher,
} from "../src/terminal/terminalHost/terminalHostClient.js";
import {
  ensurePrivateTerminalHostDir,
  terminalHostPaths,
} from "../src/terminal/terminalHost/terminalHostProtocol.js";
import { createTerminalService as createTerminalServiceImpl } from "../src/terminal/terminalService.js";
import type { ISettingService } from "../src/setting/setting.js";

// Socket paths are limited to 104 bytes on macOS, so the scratch folders sit directly under /private/tmp.
const SCRATCH_PARENT =
  process.env.ORVLET_TEST_SHORT_TMP ?? `/private/tmp/orvlet-test-${process.getuid?.() ?? 0}`;
const HOST_TMPDIR = join(SCRATCH_PARENT, "host-tmp");
const MAIN = fileURLToPath(
  new URL("../src/terminal/terminalHost/terminalHostMain.ts", import.meta.url),
);
const LAUNCHER: TerminalHostLauncher = {
  command: process.execPath,
  // The host starts with its folder as cwd, so the loader is passed by absolute URL.
  args: ["--import", import.meta.resolve("tsx"), MAIN, "--orvlet-terminal-host"],
  // Only tests run the host through tsx (the desktop ships bundled JS). A private TMPDIR keeps the
  // loader cache small and unshared: against a harness's shared, bloated cache a cold host start can
  // exceed the client's start budget under parallel gate load and fail every test in this file.
  env: { TMPDIR: HOST_TMPDIR },
};
// Shells started through the terminal service inherit this process's environment. A scratch home and zsh config
// keep them away from the user's real dotfiles and shell history.
const SCRATCH_HOME = mkdtempSync(join(tmpdir(), "orvlet-terminal-home-"));
process.env.HOME = SCRATCH_HOME;
process.env.ZDOTDIR = SCRATCH_HOME;
process.env.HISTFILE = join(SCRATCH_HOME, ".zsh_history");
const SHELL_ENV: Record<string, string> = {
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  HOME: SCRATCH_HOME,
  TERM: "xterm-256color",
  PS1: "$ ",
};
const hostPids = new Set<number>();
const folders: string[] = [];
// Every client, service and shell is registered so `after` releases it even when a test failed
// halfway: an undisposed service holds a local PTY (the host-start fallback) or a host socket, and
// the test worker then never exits (the row-1732 gate hang).
const clients = new Set<TerminalHostClient>();
const services = new Set<ReturnType<typeof createTerminalServiceImpl>>();
const shellPids = new Set<number>();

async function connectOrStartTerminalHost(
  options: Parameters<typeof connectOrStartTerminalHostImpl>[0],
): Promise<TerminalHostClient> {
  const client = await connectOrStartTerminalHostImpl(options);
  clients.add(client);
  return client;
}

async function probeTerminalHost(dir: string): Promise<TerminalHostClient | null> {
  const client = await probeTerminalHostImpl(dir);
  if (client) clients.add(client);
  return client;
}

function createTerminalService(
  dependencies: Parameters<typeof createTerminalServiceImpl>[0],
): ReturnType<typeof createTerminalServiceImpl> {
  const service = createTerminalServiceImpl(dependencies);
  services.add(service);
  return service;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function descendantsOf(pid: number): number[] {
  const out = execFileSync("/bin/ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
  const children = new Map<number, number[]>();
  for (const line of out.split("\n")) {
    const [a, b] = line.trim().split(/\s+/).map(Number);
    if (!a || b === undefined) continue;
    children.set(b, [...(children.get(b) ?? []), a]);
  }
  const result: number[] = [];
  const stack = [...(children.get(pid) ?? [])];
  while (stack.length) {
    const next = stack.pop()!;
    result.push(next);
    stack.push(...(children.get(next) ?? []));
  }
  return result;
}

async function scratchDir(): Promise<string> {
  await mkdir(HOST_TMPDIR, { recursive: true });
  const dir = await mkdtemp(join(SCRATCH_PARENT, "w7th-"));
  folders.push(dir);
  await chmod(dir, 0o700);
  return dir;
}

async function startHost(
  limits: {
    idleMs?: number;
    emptyExitMs?: number;
    maxSessions?: number;
    maxAgentSessions?: number;
  } = {},
) {
  const dir = await scratchDir();
  const client = await connectOrStartTerminalHost({
    dir,
    launcher: LAUNCHER,
    env: process.env,
    limits: { emptyExitMs: 60_000, ...limits },
  });
  hostPids.add(client.hostPid);
  return { dir, client };
}

function collect(client: TerminalHostClient, id: string): { text: () => string } {
  let text = "";
  client.onData((sessionId, data) => {
    if (sessionId === id) text += data;
  });
  return { text: () => text };
}

async function createShell(client: TerminalHostClient, workspaceKey = "/work/a") {
  const created = await client.create({
    workspaceKey,
    cwd: "/tmp",
    cols: 80,
    rows: 24,
    shell: "/bin/sh",
    env: SHELL_ENV,
  });
  shellPids.add(created.pid);
  return created;
}

after(async () => {
  // Release everything the tests created, including what a failed assertion left behind: disposing a
  // service ends its local PTYs and closes its host connection. The pid sweeps then end hosts whose
  // start timed out before any client existed (named only by their pid file), shells orphaned by a
  // killed host (named by shellPids), and any test-spawned descendant of this worker still alive.
  for (const service of services) {
    try {
      service.disposeAll();
    } catch {
      // Already disposed.
    }
  }
  for (const client of clients) {
    try {
      client.close();
    } catch {
      // Already closed.
    }
  }
  const leftovers = new Set<number>([...hostPids, ...shellPids]);
  for (const descendant of descendantsOf(process.pid)) leftovers.add(descendant);
  for (const dir of folders) {
    const pid = Number((await readFile(terminalHostPaths(dir).pid, "utf8").catch(() => "")).trim());
    // A pid file left by a timed-out start names that host; only a pid proven to descend from this
    // worker is ever taken from a file, so a recycled pid is never signalled.
    if (Number.isInteger(pid) && pid > 1 && leftovers.has(pid)) {
      for (const descendant of descendantsOf(pid)) leftovers.add(descendant);
    }
  }
  for (const pid of leftovers) {
    if (pid !== process.pid && alive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  for (const dir of folders) await rm(dir, { recursive: true, force: true });
  rmSync(SCRATCH_HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("the folder must be private", async () => {
  const dir = await scratchDir();
  await chmod(dir, 0o755);
  await assert.rejects(ensurePrivateTerminalHostDir(dir), /not private/);
  await chmod(dir, 0o700);
  await ensurePrivateTerminalHostDir(dir);
});

test("starts, runs a shell and writes private files", async () => {
  const { dir, client } = await startHost();
  const paths = terminalHostPaths(dir);
  assert.equal((await stat(paths.socket)).mode & 0o777, 0o600);
  assert.equal((await stat(paths.token)).mode & 0o777, 0o600);
  const { id, pid } = await createShell(client);
  const output = collect(client, id);
  client.input(id, "echo HELLO_$((40+2))\n");
  await waitFor(() => output.text().includes("HELLO_42"), 5_000, "shell output");
  assert.ok(alive(pid));
  await client.killAll();
  await waitFor(() => !alive(client.hostPid) && !alive(pid), 6_000, "host and shell exit");
});

test("a connection without the token is closed", async () => {
  const { dir, client } = await startHost();
  const socket = createConnection(terminalHostPaths(dir).socket);
  const closed = new Promise<string>((resolve) => {
    let received = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => (received += chunk));
    socket.on("close", () => resolve(received));
  });
  socket.write(`${JSON.stringify({ t: "hello", v: 1, token: "0".repeat(64) })}\n`);
  assert.equal(await closed, "", "no reply to a wrong token");
  const garbage = createConnection(terminalHostPaths(dir).socket);
  await new Promise<void>((resolve) => {
    garbage.on("close", () => resolve());
    garbage.write('{"t":"list","rid":1}\n');
  });
  await client.killAll();
});

test("detach keeps the shell running and reattach returns its scrollback", async () => {
  const { dir, client } = await startHost();
  const { id, pid } = await createShell(client, "/work/reattach");
  const output = collect(client, id);
  client.input(id, "echo MARK_$((6*7))\n");
  await waitFor(() => output.text().includes("MARK_42"), 5_000, "first output");
  client.close();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(alive(pid), "shell survives its client");

  const second = await probeTerminalHost(dir);
  assert.ok(second);
  const sessions = await second.list();
  assert.deepEqual(
    sessions.map((session) => ({
      id: session.id,
      attached: session.attached,
      exited: session.exited,
    })),
    [{ id, attached: false, exited: null }],
  );
  const attached = await second.attach(id);
  assert.match(attached.scrollback, /MARK_42/);
  assert.equal(attached.exited, null);
  const live = collect(second, id);
  second.input(id, "echo AGAIN_$((1+1))\n");
  await waitFor(() => live.text().includes("AGAIN_2"), 5_000, "live output after reattach");

  const third = await probeTerminalHost(dir);
  assert.ok(third);
  await assert.rejects(third.attach(id), /another window/);
  // Row 2696: another window may watch the same terminal read-only: same scrollback, live output, no input.
  const watched = await third.observe(id);
  assert.match(watched.scrollback, /AGAIN_2/);
  const watching = collect(third, id);
  second.input(id, "echo SHARED_$((2+3))\n");
  await waitFor(() => watching.text().includes("SHARED_5"), 5_000, "observer sees live output");
  third.input(id, "echo FROM_OBSERVER\n");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.ok(!live.text().includes("FROM_OBSERVER") && !watching.text().includes("FROM_OBSERVER"), "an observer cannot type");
  // Row 2696: a custom tab name is kept by the host, so any window (and a reconnect) reads it.
  assert.equal(await third.rename(id, "Build"), "Build");
  assert.equal((await second.list()).find((session) => session.id === id)?.label, "Build");
  const fourth = await probeTerminalHost(dir);
  assert.ok(fourth);
  assert.equal((await fourth.list()).find((session) => session.id === id)?.label, "Build");
  assert.equal(await fourth.rename(id, ""), null, "an empty name clears it");
  assert.equal((await fourth.list()).find((session) => session.id === id)?.label, undefined);
  fourth.close();
  third.close();
  await second.killAll();
  await waitFor(() => !alive(pid), 6_000, "shell ends");
});

test("row 3401: OSC 7577 sequences are stripped from output and scrollback and the token never reaches the shell", async () => {
  const { dir, client } = await startHost();
  const scriptDir = await scratchDir();
  // The sequences are written by a script file, so the PTY's echo of the typed command line never contains them.
  const script = join(scriptDir, "emit.sh");
  await writeFile(
    script,
    [
      "echo ENVTOKEN_[${OSC7577_TOKEN:-absent}]",
      "printf 'A1_\\033]7577;session=sess-3401;profile=default;tokenPresent=1\\007_A2\\n'",
      "printf 'B1_\\033]7577;session=x;profile=p;token=row3401-secret-token\\033\\\\_B2\\n'",
      "printf 'C1_\\033]7577;sess'",
      "sleep 0.3",
      "printf 'ion=sess-3402;profile=default\\007_C2\\n'",
      "echo EMIT_DONE",
      "",
    ].join("\n"),
  );
  const created = await client.create({
    workspaceKey: "/work/osc7577",
    cwd: "/tmp",
    cols: 80,
    rows: 24,
    shell: "/bin/sh",
    env: { ...SHELL_ENV, OSC7577_TOKEN: "row3401-secret-token" },
  });
  shellPids.add(created.pid);
  const { id } = created;
  const output = collect(client, id);
  client.input(id, `sh ${script}\n`);
  await waitFor(() => /\nEMIT_DONE/.test(output.text()), 10_000, "script finished");
  const streamed = output.text();
  assert.match(streamed, /ENVTOKEN_\[absent\]/, "OSC7577_TOKEN is scrubbed from the PTY environment");
  assert.ok(streamed.includes("A1__A2") && streamed.includes("B1__B2") && streamed.includes("C1__C2"), `visible text around the sequences is intact: ${JSON.stringify(streamed.slice(-400))}`);
  assert.ok(!streamed.includes("7577;") && !streamed.includes("row3401-secret-token") && !streamed.includes("sess-3401"), "no OSC 7577 payload reached the data stream");
  client.close();
  await new Promise((resolve) => setTimeout(resolve, 300));
  const second = await probeTerminalHost(dir);
  assert.ok(second);
  const attached = await second.attach(id);
  assert.ok(!attached.scrollback.includes("7577;") && !attached.scrollback.includes("row3401-secret-token"), "scrollback replay carries no OSC 7577 payload");
  await second.killAll();
});

test("a shell that exits while detached reports its exit once", async () => {
  const { dir, client } = await startHost();
  const { id } = await createShell(client, "/work/exited");
  client.input(id, "sleep 0.3; exit 3\n");
  client.close();
  const second = await probeTerminalHost(dir);
  assert.ok(second);
  await waitFor(
    async () => (await second.list()).some((session) => session.exited?.code === 3),
    5_000,
    "exit recorded",
  );
  const attached = await second.attach(id);
  assert.deepEqual(attached.exited, { code: 3 });
  assert.equal((await second.list()).length, 0, "forgotten after it was shown");
  await second.killAll();
});

test("the session cap is enforced", async () => {
  const { client } = await startHost({ maxSessions: 2 });
  await createShell(client);
  await createShell(client);
  await assert.rejects(createShell(client), /Too many background terminals \(2\)/);
  await client.killAll();
});

test("idle exit ends the host and its shells", async () => {
  const { client } = await startHost({ idleMs: 1_500 });
  const hostPid = client.hostPid;
  const { id, pid } = await createShell(client);
  client.input(id, "sleep 600 &\n");
  await new Promise((resolve) => setTimeout(resolve, 500));
  const tree = descendantsOf(hostPid);
  assert.ok(tree.length >= 2, "shell and its background job");
  client.close();
  await waitFor(() => !alive(hostPid), 10_000, "host idle exit");
  await waitFor(() => tree.every((child) => !alive(child)), 5_000, "no process of the host tree");
  assert.equal(alive(pid), false);
});

test("killAll leaves no process of the host tree", async () => {
  const { client } = await startHost();
  const hostPid = client.hostPid;
  for (let index = 0; index < 3; index += 1) {
    const { id } = await createShell(client);
    client.input(id, "sleep 600 &\nsleep 601\n");
  }
  await new Promise((resolve) => setTimeout(resolve, 800));
  const tree = descendantsOf(hostPid);
  assert.ok(tree.length >= 6, `expected shells and sleeps, got ${tree.length}`);
  await client.killAll();
  await waitFor(
    () => !alive(hostPid) && tree.every((child) => !alive(child)),
    8_000,
    "all processes gone",
  );
});

test("SIGKILL of the host ends its shells", async () => {
  const { client } = await startHost();
  const hostPid = client.hostPid;
  const shells = [await createShell(client), await createShell(client)];
  // Both shells must really be running first: if the master closes while node-pty's helper is still
  // opening the PTY slave (spawn-helper), the helper stays blocked in open() and never sees SIGHUP.
  const outputs = shells.map((shell) => collect(client, shell.id));
  shells.forEach((shell, index) => client.input(shell.id, `echo UP_${index}\n`));
  await waitFor(
    () => outputs.every((output, index) => output.text().includes(`UP_${index}`)),
    5_000,
    "both shells running",
  );
  process.kill(hostPid, "SIGKILL");
  await waitFor(() => shells.every((shell) => !alive(shell.pid)), 5_000, "shells receive SIGHUP");
});

test("a Local Host with the setting off ends a running host", async () => {
  const { dir, client } = await startHost();
  const hostPid = client.hostPid;
  const { pid } = await createShell(client);
  client.close();
  const settingService = {
    get: async () => ({ terminalKeepRunningAfterQuit: false }),
  } as unknown as ISettingService;
  const service = createTerminalService({
    settingService,
    persistentHost: { dir, launcher: LAUNCHER },
  });
  await waitFor(() => !alive(hostPid) && !alive(pid), 8_000, "host ended by a disabled service");
  const status = await service.getBackgroundTerminalStatus();
  assert.deepEqual(status, { supported: true, running: 0 });
  service.disposeAll();
  assert.equal(await readFile(terminalHostPaths(dir).pid, "utf8").catch(() => "gone"), "gone");
});

test("the terminal service reattaches a background terminal with its scrollback", async () => {
  const dir = await scratchDir();
  const settingService = {
    get: async () => ({ terminalKeepRunningAfterQuit: true, terminalInheritSystemProfile: false }),
  } as unknown as ISettingService;
  const first = createTerminalService({
    settingService,
    persistentHost: { dir, launcher: LAUNCHER },
  });
  const created = await first.create({
    cols: 80,
    rows: 24,
    cwd: "/tmp",
    workspaceKey: "/work/svc",
  });
  assert.equal(created.backgroundNotice, undefined);
  const probe = await probeTerminalHost(dir);
  assert.ok(probe, "the service started a host");
  hostPids.add(probe.hostPid);
  probe.close();
  let text = "";
  first.onDynamicData(created.id)((data) => (text += data));
  await first.write({ id: created.id, data: "echo SVC_$((20+3))\n" });
  await waitFor(() => text.includes("SVC_23"), 5_000, "service output");
  first.disposeAll(); // window closed: detach only

  const second = createTerminalService({
    settingService,
    persistentHost: { dir, launcher: LAUNCHER },
  });
  assert.deepEqual(await second.getBackgroundTerminalStatus(), { supported: true, running: 1 });
  const restored = await second.create({
    cols: 80,
    rows: 24,
    cwd: "/tmp",
    workspaceKey: "/work/svc",
    reattach: true,
  });
  assert.ok(restored.restored);
  assert.match(restored.restored.scrollback, /SVC_23/);
  const fresh = await second.create({
    cols: 80,
    rows: 24,
    cwd: "/tmp",
    workspaceKey: "/work/svc",
    reattach: true,
  });
  assert.equal(fresh.restored, undefined, "nothing left to reattach: a new shell");
  // A renderer reload: the subscriber of a terminal goes away and the next reattach picks it up again.
  const subscription = second.onDynamicData(restored.id)(() => undefined);
  subscription.dispose();
  const reloaded = await second.create({
    cols: 80,
    rows: 24,
    cwd: "/tmp",
    workspaceKey: "/work/svc",
    reattach: true,
  });
  assert.match(reloaded.restored?.scrollback ?? "", /SVC_23/);
  await assert.rejects(second.write({ id: restored.id, data: "x" }), /Terminal not found/);
  assert.deepEqual(await second.endBackgroundTerminals(), { ended: 2 });
  second.disposeAll();
  const leftover = await probeTerminalHost(dir);
  assert.equal(leftover, null);
});

test("a second window observes the first window's terminal read-only and keeps its custom name", async () => {
  const dir = await scratchDir();
  const settingService = {
    get: async () => ({ terminalKeepRunningAfterQuit: true, terminalInheritSystemProfile: false }),
  } as unknown as ISettingService;
  const first = createTerminalService({
    settingService,
    persistentHost: { dir, launcher: LAUNCHER },
  });
  const mine = await first.create({ cols: 80, rows: 24, cwd: "/tmp", workspaceKey: "/work/two-window" });
  let mineText = "";
  first.onDynamicData(mine.id)((data) => (mineText += data));
  await first.write({ id: mine.id, data: "echo OWNER_$((5*5))\n" });
  await waitFor(() => mineText.includes("OWNER_25"), 5_000, "the owner's shell");

  const second = createTerminalService({
    settingService,
    persistentHost: { dir, launcher: LAUNCHER },
  });
  // Row 2696: the other window owns it, yet this window is offered a tab to watch.
  assert.deepEqual(await second.listBackgroundTerminals({ workspaceKey: "/work/two-window" }), { unattached: 1 });
  const observed = await second.create({
    cols: 80,
    rows: 24,
    cwd: "/tmp",
    workspaceKey: "/work/two-window",
    reattach: true,
  });
  assert.equal(observed.readOnly, true);
  assert.match(observed.restored?.scrollback ?? "", /OWNER_25/);
  assert.equal(await second.rename({ id: observed.id, name: "Build log" }), "Build log");
  // Typing in the observer never reaches the owner's PTY.
  await second.write({ id: observed.id, data: "echo FROM_OBSERVER\n" });
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.ok(!mineText.includes("FROM_OBSERVER"), "the observer cannot type into the owner's shell");

  // The name lives in the host: a later window (and a restart of this one) reads it back.
  second.disposeAll();
  const third = createTerminalService({
    settingService,
    persistentHost: { dir, launcher: LAUNCHER },
  });
  const renamed = await third.create({
    cols: 80,
    rows: 24,
    cwd: "/tmp",
    workspaceKey: "/work/two-window",
    reattach: true,
  });
  assert.equal(renamed.title, "Build log");
  assert.equal(renamed.readOnly, true, "the first window still owns it");
  // Closing the observer tab only detaches: the owner's shell keeps running (row 2696).
  await third.dispose({ id: renamed.id });
  await first.write({ id: mine.id, data: "echo STILL_$((2*3))\n" });
  await waitFor(() => mineText.includes("STILL_6"), 5_000, "the owner's shell after the observer closed");
  third.disposeAll();
  first.disposeAll();
  await first.endBackgroundTerminals();
});

test("a hidden terminal's zero size does not drop the host connection, and an ended id's events do not throw", async () => {
  const dir = await scratchDir();
  const settingService = {
    get: async () => ({ terminalKeepRunningAfterQuit: true, terminalInheritSystemProfile: false }),
  } as unknown as ISettingService;
  const service = createTerminalService({
    settingService,
    persistentHost: { dir, launcher: LAUNCHER },
  });
  // A terminal pane measured while collapsed reports 0 or 1 rows; the host accepts 2..1000.
  const first = await service.create({
    cols: 80,
    rows: 0,
    cwd: "/tmp",
    workspaceKey: "/work/zero",
  });
  const second = await service.create({
    cols: 80,
    rows: 24,
    cwd: "/tmp",
    workspaceKey: "/work/zero",
  });
  const probe = await probeTerminalHost(dir);
  assert.ok(probe);
  hostPids.add(probe.hostPid);
  probe.close();
  let text = "";
  service.onDynamicData(second.id)((data) => (text += data));
  await service.resize({ id: first.id, cols: 0, rows: 1 });
  await service.resize({ id: second.id, cols: 3000, rows: 0 });
  await service.write({ id: second.id, data: "echo STILL_$((40+2))\n" });
  await waitFor(() => text.includes("STILL_42"), 5_000, "output after zero-size resizes");

  // An id that is gone (ended between create and subscribe) gets an exit, never an exception.
  const exits: number[] = [];
  assert.doesNotThrow(() =>
    service
      .onDynamicData("no-such-terminal")(() => undefined)
      .dispose(),
  );
  service.onDynamicExit("no-such-terminal")((code) => exits.push(code));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(exits, [1]);
  assert.deepEqual(await service.endBackgroundTerminals(), { ended: 2 });
  service.disposeAll();
});

// specs/herd.md, "Persistent agent panes": protocol v3 program sessions.
test("a program session runs its arguments, is listed with its label and pid, and has its own cap", async () => {
  const { client } = await startHost({ maxSessions: 1, maxAgentSessions: 1 });
  await createShell(client);
  const program = await client.create({
    workspaceKey: "/work/agents",
    cwd: "/tmp",
    cols: 80,
    rows: 24,
    shell: "/bin/sh",
    env: SHELL_ENV,
    args: ["-c", "echo AGENT_$((40+2)); sleep 30"],
    label: "Fake Agent",
    agentId: "fake-agent",
  });
  const output = collect(client, program.id);
  await waitFor(() => output.text().includes("AGENT_42"), 5_000, "program output");
  const listed = (await client.list()).find((session) => session.id === program.id);
  assert.equal(listed?.label, "Fake Agent");
  assert.equal(listed?.agentId, "fake-agent");
  assert.equal(listed?.pid, program.pid);
  assert.ok(alive(program.pid));
  // The shell cap (1) is full, but agents count apart; the agent cap (1) is full too.
  await assert.rejects(
    client.create({
      workspaceKey: "/w",
      cwd: "/tmp",
      cols: 80,
      rows: 24,
      shell: "/bin/sh",
      env: SHELL_ENV,
      args: ["-c", "sleep 30"],
      agentId: "x",
    }),
    /Too many background agents \(1\)/,
  );
  await client.killAll();
});

test("a coding agent started with Keep agents running stays in the host after its window closes", async () => {
  const dir = await scratchDir();
  const settingService = {
    get: async () => ({
      terminalKeepRunningAfterQuit: true,
      herdKeepAgentsRunning: true,
      terminalInheritSystemProfile: false,
    }),
  } as unknown as ISettingService;
  const exits: number[] = [];
  let started: string | null = null;
  const launch = (agentId: string | undefined) => ({
    file: "/bin/sh",
    args: ["-c", "echo AGENT_RUNNING; sleep 60"],
    cwd: "/tmp",
    env: SHELL_ENV,
    label: "Fake Agent · local",
    ...(agentId ? { agentId } : {}),
    onStarted: (id: string) => (started = id),
    onExit: (code: number) => exits.push(code),
  });
  const pending = new Map([
    ["agent", launch("fake-agent")],
    ["handoff", launch(undefined)],
  ]);
  const takeHandoffLaunch = (id: string) => {
    const value = pending.get(id) ?? null;
    pending.delete(id);
    return value;
  };
  const first = createTerminalService({
    settingService,
    persistentHost: { dir, launcher: LAUNCHER },
    takeHandoffLaunch,
  });
  const agent = await first.create({
    cols: 80,
    rows: 24,
    cwd: "/tmp",
    workspaceKey: "/work/agent",
    handoffId: "agent",
  });
  assert.equal(agent.shell, "Fake Agent · local");
  assert.equal(started, agent.id);
  const probe = await probeTerminalHost(dir);
  assert.ok(probe, "the agent started the host");
  hostPids.add(probe.hostPid);
  const sessions = await probe.list();
  probe.close();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.agentId, "fake-agent");
  const agentPid = sessions[0]!.pid!;
  const snapshot = first.listPaneSnapshots().find((pane) => pane.terminalId === agent.id);
  assert.equal(snapshot?.pid, agentPid, "Herd sees the hosted agent's process");

  // Unmarked handoffs without an agent id stay local.
  const handoff = await first.create({
    cols: 80,
    rows: 24,
    cwd: "/tmp",
    workspaceKey: "/work/agent",
    handoffId: "handoff",
  });
  assert.equal(
    first.listPaneSnapshots().find((pane) => pane.terminalId === handoff.id)?.pid !== agentPid,
    true,
  );
  assert.equal((await first.getBackgroundTerminalStatus()).running, 1);
  first.disposeAll(); // the window closes: the agent keeps running
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(alive(agentPid), "the agent survived its window");

  const second = createTerminalService({
    settingService,
    persistentHost: { dir, launcher: LAUNCHER },
  });
  const restored = await second.create({
    cols: 80,
    rows: 24,
    cwd: "/tmp",
    workspaceKey: "/work/agent",
    reattach: true,
  });
  assert.equal(restored.shell, "Fake Agent · local", "it comes back under its own label");
  assert.match(restored.restored?.scrollback ?? "", /AGENT_RUNNING/);
  assert.equal(
    second.listPaneSnapshots().find((pane) => pane.terminalId === restored.id)?.pid,
    agentPid,
  );
  assert.deepEqual(await second.endBackgroundTerminals(), { ended: 1 });
  second.disposeAll();
  await waitFor(() => !alive(agentPid), 5_000, "the agent ended with the host");
});

test("a kept agent reattaches without claiming a detached task handoff in the same host", async () => {
  const dir = await scratchDir();
  const settingService = {
    get: async () => ({
      terminalKeepRunningAfterQuit: true,
      herdKeepAgentsRunning: true,
      terminalInheritSystemProfile: false,
      terminalShellIntegration: false,
    }),
  } as unknown as ISettingService;
  const persistentHost = {
    dir,
    launcher: LAUNCHER,
    limits: { maxSessions: 1, maxAgentSessions: 1, emptyExitMs: 60_000 },
  };
  const first = createTerminalService({
    settingService,
    persistentHost,
    takeHandoffLaunch: (id) => ({
      file: "/bin/sh",
      args: ["-c", "echo MIXED_READY; exec sleep 60", "--resume", "mixed-task"],
      cwd: "/tmp",
      env: SHELL_ENV,
      label: id === "agent" ? "Mixed Agent" : "Task TUI",
      ...(id === "agent"
        ? { agentId: "mixed-agent" }
        : { persistentHandoff: { taskId: "mixed-task", handoffId: "task" } }),
      onStarted() {},
      onExit() {},
    }),
  });
  const second = createTerminalService({ settingService, persistentHost });
  try {
    // Filling the shell/handoff cap does not consume the independent coding-agent cap.
    await first.create({ cols: 80, rows: 24, workspaceKey: "/work/mixed", handoffId: "task" });
    await first.create({ cols: 80, rows: 24, workspaceKey: "/work/mixed", handoffId: "agent" });
    const probe = await probeTerminalHost(dir);
    assert.ok(probe);
    hostPids.add(probe.hostPid);
    const sessions = await probe.list();
    probe.close();
    assert.equal(sessions.length, 2);
    const handoff = sessions.find((session) => session.handoff?.taskId === "mixed-task");
    const agent = sessions.find((session) => session.agentId === "mixed-agent");
    assert.ok(handoff?.pid);
    assert.ok(agent?.pid);
    first.disposeAll();
    await waitFor(
      async () => {
        const client = await probeTerminalHost(dir);
        if (!client) return false;
        try {
          return (await client.list()).every((session) => !session.attached);
        } finally {
          client.close();
        }
      },
      5_000,
      "both mixed sessions detached",
    );
    const restored = await second.create({
      cols: 80,
      rows: 24,
      workspaceKey: "/work/mixed",
      reattach: true,
    });
    assert.equal(restored.shell, "Mixed Agent");
    assert.equal(
      second.listPaneSnapshots().find((pane) => pane.terminalId === restored.id)?.pid,
      agent.pid,
    );
    const reopened = await probeTerminalHost(dir);
    assert.ok(reopened);
    const current = await reopened.list();
    reopened.close();
    assert.equal(current.find((session) => session.id === handoff.id)?.attached, false);
    assert.equal(current.find((session) => session.id === agent.id)?.attached, true);
    assert.deepEqual(await second.endBackgroundTerminals(), { ended: 2 });
    await waitFor(
      () => !alive(handoff.pid!) && !alive(agent.pid!),
      5_000,
      "both mixed processes ended",
    );
  } finally {
    first.disposeAll();
    second.disposeAll();
    // Also clean up when a creation or assertion fails before the normal End all path.
    const cleanup = await probeTerminalHost(dir).catch(() => null);
    if (cleanup) {
      try {
        await cleanup.killAll();
      } finally {
        cleanup.close();
      }
    }
  }
});
