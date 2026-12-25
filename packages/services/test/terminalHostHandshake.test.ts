// specs/persistent-terminals.md, "Version handshake" and "Limits and lifetime": the Local Host
// identifies a terminal host of another protocol version and ends it safely, and only authenticated
// clients keep a host alive. Fake hosts run as separate Node processes started with the host's argv
// marker; the real host runs with real node-pty shells. Run under the process-count watchdog:
//   pnpm exec tsx --test packages/services/test/terminalHostHandshake.test.ts
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import {
  connectOrStartTerminalHost as connectOrStartTerminalHostImpl,
  endTerminalHost,
  probeTerminalHost as probeTerminalHostImpl,
  type TerminalHostClient,
  type TerminalHostLauncher,
} from "../src/terminal/terminalHost/terminalHostClient.js";
import { TERMINAL_HOST_PROTOCOL_VERSION, terminalHostPaths } from "../src/terminal/terminalHost/terminalHostProtocol.js";
import { createTerminalService as createTerminalServiceImpl } from "../src/terminal/terminalService.js";
import type { ISettingService } from "../src/setting/setting.js";

const SCRATCH_PARENT =
  process.env.ORVLET_TEST_SHORT_TMP ?? `/private/tmp/orvlet-test-${process.getuid?.() ?? 0}`;
const HOST_TMPDIR = join(SCRATCH_PARENT, "host-tmp");
const MAIN = fileURLToPath(new URL("../src/terminal/terminalHost/terminalHostMain.ts", import.meta.url));
const LAUNCHER: TerminalHostLauncher = {
  command: process.execPath,
  args: ["--import", import.meta.resolve("tsx"), MAIN, "--orvlet-terminal-host"],
  // Only tests run the host through tsx; a private TMPDIR keeps its loader cache small and unshared
  // so a cold host start stays within the client's start budget under parallel gate load.
  env: { TMPDIR: HOST_TMPDIR },
};
// A scratch home keeps the test shells away from the user's real dotfiles and shell history.
const SCRATCH_HOME = mkdtempSync(join(tmpdir(), "orvlet-terminal-home-"));
const SHELL_ENV: Record<string, string> = {
  PATH: "/usr/bin:/bin",
  HOME: SCRATCH_HOME,
  HISTFILE: join(SCRATCH_HOME, ".sh_history"),
  PS1: "$ ",
};
after(() => rmSync(SCRATCH_HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
const children = new Set<ChildProcess>();
const pids = new Set<number>();
const folders: string[] = [];
// Registered so `after` releases them even when a test failed halfway; an undisposed service or an
// open client socket would keep the test worker (and the gate) from ever exiting.
const clients = new Set<TerminalHostClient>();
const services = new Set<ReturnType<typeof createTerminalServiceImpl>>();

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

function descendantsOf(pid: number): number[] {
  const out = execFileSync("/bin/ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
  const childrenByParent = new Map<number, number[]>();
  for (const line of out.split("\n")) {
    const [a, b] = line.trim().split(/\s+/).map(Number);
    if (!a || b === undefined) continue;
    childrenByParent.set(b, [...(childrenByParent.get(b) ?? []), a]);
  }
  const result: number[] = [];
  const stack = [...(childrenByParent.get(pid) ?? [])];
  while (stack.length) {
    const next = stack.pop()!;
    result.push(next);
    stack.push(...(childrenByParent.get(next) ?? []));
  }
  return result;
}

/**
 * A fake terminal host of another version. `v1`: the protocol before the handshake (a hello with
 * another version is closed without a reply; `killAll` ends it). `newer`: a later protocol that
 * follows the handshake contract (`incompatible`, then `terminate`). `deaf`: answers nothing.
 */
const FAKE_HOST = String.raw`
import { createServer } from "node:net";
import { appendFileSync, chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.env.ORVLET_TERMINAL_HOST_DIR;
const mode = process.env.FAKE_MODE;
const log = (line) => appendFileSync(join(dir, "fake.log"), line + "\n");
const token = "f".repeat(64);
writeFileSync(join(dir, "token"), token, { mode: 0o600 });
writeFileSync(join(dir, "host.pid"), String(process.pid), { mode: 0o600 });
const cleanup = () => { for (const f of ["host.sock", "token", "host.pid"]) rmSync(join(dir, f), { force: true }); };
const end = (why) => { log("end " + why); cleanup(); process.exit(0); };
process.on("SIGTERM", () => end("SIGTERM"));
const server = createServer((socket) => {
  socket.setEncoding("utf8");
  let buffer = "";
  let state = "new";
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    if (mode === "deaf") { socket.destroy(); return; }
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      log("recv " + msg.t + (msg.v !== undefined ? " v" + msg.v : ""));
      if (state === "new") {
        if (msg.t !== "hello" || msg.token !== token) { socket.destroy(); return; }
        const own = mode === "v1" ? 1 : 99;
        if (msg.v === own) { state = "ready"; socket.write(JSON.stringify({ t: "ready", pid: process.pid, maxSessions: 16 }) + "\n"); continue; }
        if (mode === "v1") { socket.destroy(); return; }
        state = "incompatible";
        socket.write(JSON.stringify({ t: "incompatible", v: own, pid: process.pid }) + "\n");
        continue;
      }
      if (state === "incompatible" && msg.t === "terminate") { socket.write(JSON.stringify({ t: "terminating" }) + "\n"); setTimeout(() => end("terminate"), 20); return; }
      if (state === "ready" && msg.t === "killAll") { socket.write(JSON.stringify({ t: "killed", rid: msg.rid }) + "\n"); setTimeout(() => end("killAll"), 20); return; }
      if (state === "ready" && msg.t === "list") { socket.write(JSON.stringify({ t: "sessions", rid: msg.rid, sessions: [] }) + "\n"); continue; }
      socket.destroy();
      return;
    }
  });
});
server.listen(join(dir, "host.sock"), () => { chmodSync(join(dir, "host.sock"), 0o600); log("listening " + mode); });
setTimeout(() => end("test timeout"), 60_000);
`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`timed out waiting for ${label}`);
}

async function scratchDir(): Promise<string> {
  await mkdir(HOST_TMPDIR, { recursive: true });
  const dir = await mkdtemp(join(SCRATCH_PARENT, "w7hs-"));
  folders.push(dir);
  await chmod(dir, 0o700);
  return dir;
}

async function startFake(mode: "v1" | "newer" | "deaf"): Promise<{ dir: string; pid: number; log: () => Promise<string> }> {
  const dir = await scratchDir();
  const script = join(dir, "fake-host.mjs");
  await writeFile(script, FAKE_HOST);
  // The fake runs with its folder as cwd and the host's argv marker, like a real host.
  const child = spawn(process.execPath, [script, "--orvlet-terminal-host"], {
    cwd: dir,
    env: { ...process.env, ORVLET_TERMINAL_HOST_DIR: dir, FAKE_MODE: mode },
    stdio: "ignore",
  });
  children.add(child);
  pids.add(child.pid!);
  const log = () => readFile(join(dir, "fake.log"), "utf8").catch(() => "");
  await waitFor(async () => (await log()).includes("listening"), 5_000, "fake host listening");
  return { dir, pid: child.pid!, log };
}

after(async () => {
  // Release everything the tests created, including what a failed assertion left behind, then end
  // hosts named only by a folder's pid file (a start that timed out) and any worker descendant left.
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
  for (const child of children) child.kill("SIGKILL");
  const leftovers = new Set<number>(pids);
  for (const descendant of descendantsOf(process.pid)) leftovers.add(descendant);
  for (const dir of folders) {
    const pid = Number((await readFile(terminalHostPaths(dir).pid, "utf8").catch(() => "")).trim());
    // A pid file can name a foreign process (one test writes a bystander's pid on purpose): only a
    // pid proven to descend from this worker is ever added from a file.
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
});

test("the protocol version was raised past the pre-handshake version", () => {
  assert.ok(TERMINAL_HOST_PROTOCOL_VERSION >= 2);
});

test("an older (v1) host is ended through its own protocol and replaced", async () => {
  const fake = await startFake("v1");
  const client = await connectOrStartTerminalHost({ dir: fake.dir, launcher: LAUNCHER, env: process.env, limits: { emptyExitMs: 60_000 } });
  pids.add(client.hostPid);
  assert.notEqual(client.hostPid, fake.pid, "the app does not keep talking to the old host");
  assert.equal(alive(fake.pid), false, "the old host is gone");
  assert.match(await fake.log(), /recv killAll[\s\S]*end killAll/);
  const { id } = await client.create({ workspaceKey: "/w", cwd: "/tmp", cols: 80, rows: 24, shell: "/bin/sh", env: SHELL_ENV });
  assert.ok(id);
  await client.killAll();
  await waitFor(() => !alive(client.hostPid), 6_000, "new host exits");
});

test("an unresponsive old host is ended by pid after the ownership checks", async () => {
  const fake = await startFake("deaf");
  const client = await connectOrStartTerminalHost({ dir: fake.dir, launcher: LAUNCHER, env: process.env, limits: { emptyExitMs: 60_000 } });
  pids.add(client.hostPid);
  assert.equal(alive(fake.pid), false);
  assert.match(await fake.log(), /end SIGTERM/);
  await client.killAll();
  await waitFor(() => !alive(client.hostPid), 6_000, "new host exits");
});

test("a pid that is not this folder's terminal host is never signalled", async () => {
  const dir = await scratchDir();
  const paths = terminalHostPaths(dir);
  // A process of this user that is not a terminal host, named by the pid file; a socket that answers nothing.
  const bystander = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
  children.add(bystander);
  await writeFile(paths.pid, String(bystander.pid), { mode: 0o600 });
  await writeFile(paths.token, "e".repeat(64), { mode: 0o600 });
  const { createServer } = await import("node:net");
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(paths.socket, () => resolve()));
  try {
    await assert.rejects(
      connectOrStartTerminalHost({ dir, launcher: LAUNCHER, env: process.env }),
      /could not be ended/,
    );
    assert.ok(alive(bystander.pid!), "the unrelated process is untouched");
  } finally {
    server.close();
  }
});

test("a newer host is left running when a terminal opens, and ended when the user ends background terminals", async () => {
  const fake = await startFake("newer");
  await assert.rejects(
    connectOrStartTerminalHost({ dir: fake.dir, launcher: LAUNCHER, env: process.env }),
    /newer version of Orvlet/,
  );
  assert.ok(alive(fake.pid), "an older app does not end a newer host on its own");
  assert.equal(await probeTerminalHost(fake.dir), null);
  const settingService = {
    get: async () => ({ terminalKeepRunningAfterQuit: true }),
  } as unknown as ISettingService;
  const service = createTerminalService({ settingService, persistentHost: { dir: fake.dir, launcher: LAUNCHER } });
  const status = await service.getBackgroundTerminalStatus();
  assert.equal(status.otherVersion, true, JSON.stringify(status));
  await service.endBackgroundTerminals();
  await waitFor(() => !alive(fake.pid), 5_000, "newer host ended on request");
  assert.match(await fake.log(), /recv terminate[\s\S]*end terminate/);
  service.disposeAll();
});

test("with the setting off, a Local Host ends an incompatible host too", async () => {
  const fake = await startFake("v1");
  const settingService = {
    get: async () => ({ terminalKeepRunningAfterQuit: false }),
  } as unknown as ISettingService;
  const service = createTerminalService({ settingService, persistentHost: { dir: fake.dir, launcher: LAUNCHER } });
  await waitFor(() => !alive(fake.pid), 8_000, "old host ended by a disabled service");
  service.disposeAll();
});

test("endTerminalHost ends a host of this version and reports nothing to end afterwards", async () => {
  const dir = await scratchDir();
  const client = await connectOrStartTerminalHost({ dir, launcher: LAUNCHER, env: process.env, limits: { emptyExitMs: 60_000 } });
  pids.add(client.hostPid);
  client.close();
  assert.equal(await endTerminalHost(dir), true);
  await waitFor(() => !alive(client.hostPid), 6_000, "host ended");
  assert.equal(await endTerminalHost(dir), false);
});

test("connections that never authenticate do not keep an idle host alive", async () => {
  const dir = await scratchDir();
  const client = await connectOrStartTerminalHost({
    dir,
    launcher: LAUNCHER,
    env: process.env,
    limits: { idleMs: 1_500, emptyExitMs: 60_000 },
  });
  const hostPid = client.hostPid;
  pids.add(hostPid);
  const { pid: shellPid } = await client.create({ workspaceKey: "/w", cwd: "/tmp", cols: 80, rows: 24, shell: "/bin/sh", env: SHELL_ENV });
  client.close();
  // Someone keeps connecting without the token (never sends a valid hello).
  let stop = false;
  const pinger = (async () => {
    while (!stop) {
      const socket = createConnection(terminalHostPaths(dir).socket);
      socket.on("error", () => undefined);
      await new Promise((resolve) => setTimeout(resolve, 200));
      socket.destroy();
    }
  })();
  try {
    await waitFor(() => !alive(hostPid), 8_000, "idle exit despite unauthenticated connections");
    await waitFor(() => !alive(shellPid), 5_000, "its shell ends");
  } finally {
    stop = true;
    await pinger;
  }
});
