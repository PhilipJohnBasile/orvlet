// Run with: pnpm exec tsx --test packages/server/test/keeper.row1749.test.ts
// Row 1749 (specs/ssh-remote-workspaces.md, "Keeping tasks running while disconnected"): the keeper
// runs as real processes. The attach bridge is what the SSH exec runs; the keeper is a detached
// process that outlives it, accepts the next client and ends only by its idle limits or an explicit
// stop. Its services are replaced by a small echo server so no SSH, sshd or model is involved.
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deriveKeeperKey, KEEPER_MAX_SOCKET_PATH, keeperPaths, parseKeeperKey } from "../src/keeper/keeperProtocol.js";
import { ensureKeeperSocketDir, pruneStaleKeeperSockets } from "../src/keeper/keeperSocketDir.js";

const HARNESS = fileURLToPath(new URL("./fixtures/keeperHarness.ts", import.meta.url));
const KEY = deriveKeeperKey("test-install", "ssh-group-A");

interface Env { root: string; env: NodeJS.ProcessEnv }

async function fixture(t: test.TestContext, extra: Record<string, string> = {}): Promise<Env> {
  // A short path under /tmp: unix socket paths are limited to about 100 bytes (macOS's tmpdir is longer).
  const root = await mkdtemp(join("/tmp", "kp-"));
  const env = { ...process.env, NODE_OPTIONS: "--import tsx", ORVLET_SERVER_RUNTIME_ROOT: root, ...extra };
  t.after(async () => {
    // Stop any keeper left behind, then remove the folder.
    await runBridge(env, "--keeper-stop").exited.catch(() => undefined);
    const meta = await readFile(keeperPaths(root, KEY).meta, "utf8").catch(() => "");
    if (meta) {
      try { process.kill((JSON.parse(meta) as { pid: number }).pid, "SIGKILL"); } catch { /* gone */ }
    }
    await rm(root, { recursive: true, force: true });
  });
  return { root, env };
}

async function waitUntilGone(pid: number, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { process.kill(pid, 0); } catch { return; }
    if (Date.now() > deadline) throw new Error(`process ${pid} is still alive`);
    await sleep(100);
  }
}

function runBridge(env: NodeJS.ProcessEnv, flag: string, key = KEY) {
  const child = spawn(process.execPath, ["--import", "tsx", HARNESS, flag, key], { env, stdio: "pipe" }) as ChildProcessWithoutNullStreams;
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  let buffer = "";
  const waiters: Array<() => void> = [];
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    for (const wake of waiters.splice(0)) wake();
  });
  const line = async (timeoutMs = 40_000): Promise<string> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline !== -1) {
        const out = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        return out;
      }
      if (Date.now() > deadline) throw new Error("timed out waiting for a line");
      await new Promise<void>((resolve) => { waiters.push(resolve); setTimeout(resolve, 100); });
    }
  };
  return { child, exited, line, write: (text: string) => child.stdin.write(text) };
}

/** Connects like the desktop: read hello, send the ack. */
async function client(env: NodeJS.ProcessEnv) {
  const bridge = runBridge(env, "--keeper-attach");
  const hello = JSON.parse(await bridge.line()) as { type: string; pid: number; keeper: { resumed: boolean; detachedMs?: number; key: string } };
  bridge.write(`${JSON.stringify({ type: "orvlet-hello-ack", version: "test", clientId: "c1" })}\n`);
  return { ...bridge, hello };
}

test("the first attach starts a detached keeper; losing the connection leaves it running; the next attach rejoins it", async (t) => {
  const { root, env } = await fixture(t);
  const first = await client(env);
  assert.equal(first.hello.type, "orvlet-hello");
  assert.equal(first.hello.keeper.resumed, false);
  assert.equal(first.hello.keeper.key, KEY);
  first.write("ping\n");
  assert.equal(await first.line(), "echo:ping");
  first.write("pid\n");
  const keeperPid = Number(await first.line());
  assert.notEqual(keeperPid, first.child.pid, "the keeper is not the bridge");
  assert.equal(first.hello.pid, keeperPid);

  // The SSH connection is lost: the bridge ends, the keeper does not.
  first.child.stdin.end();
  assert.equal(await first.exited, 0);
  await sleep(200);
  process.kill(keeperPid, 0);
  assert.ok(existsSync(keeperPaths(root, KEY).socket));

  const second = await client(env);
  assert.equal(second.hello.keeper.resumed, true);
  assert.equal(second.hello.pid, keeperPid, "the same remote process was rejoined");
  assert.ok((second.hello.keeper.detachedMs ?? -1) >= 0);
  second.write("ping2\n");
  assert.equal(await second.line(), "echo:ping2");
  second.child.stdin.end();
  await second.exited;
});

test("data sent in the same write as the handshake ack is not lost", async (t) => {
  const { env } = await fixture(t);
  const bridge = runBridge(env, "--keeper-attach");
  await bridge.line();
  bridge.write(`${JSON.stringify({ type: "orvlet-hello-ack", version: "test", clientId: "c1" })}\nright-after-ack\n`);
  assert.equal(await bridge.line(), "echo:right-after-ack\n".trimEnd());
  bridge.child.stdin.end();
  await bridge.exited;
});

test("the keeper socket and folder are private", async (t) => {
  const { root, env } = await fixture(t);
  const c = await client(env);
  const paths = keeperPaths(root, KEY);
  assert.equal((await stat(paths.dir)).mode & 0o777, 0o700);
  assert.equal((await stat(paths.socket)).mode & 0o777, 0o600);
  assert.equal((await stat(paths.meta)).mode & 0o777, 0o600);
  c.child.stdin.end();
  await c.exited;
});

test("a new client replaces a half-open one", async (t) => {
  const { env } = await fixture(t);
  const stale = await client(env);
  const fresh = await client(env);
  assert.equal(fresh.hello.keeper.resumed, true);
  assert.equal(await stale.exited, 0, "the replaced connection's bridge ends");
  fresh.write("hi\n");
  assert.equal(await fresh.line(), "echo:hi");
  fresh.child.stdin.end();
  await fresh.exited;
});

test("a stale socket file with no keeper behind it is replaced by a fresh start", async (t) => {
  const { root, env } = await fixture(t);
  const first = await client(env);
  first.write("pid\n");
  const pid = Number(await first.line());
  first.child.stdin.end();
  await first.exited;
  process.kill(pid, "SIGKILL"); // the host rebooted or the process was killed: the socket file stays
  await sleep(300);
  assert.ok(existsSync(keeperPaths(root, KEY).socket));
  const again = await client(env);
  assert.equal(again.hello.keeper.resumed, false, "the process is gone, so this is a new one");
  assert.notEqual(again.hello.pid, pid);
  again.child.stdin.end();
  await again.exited;
});

test("a detached keeper that runs nothing ends after the idle limit; one that runs work stays", async (t) => {
  const { root, env } = await fixture(t, { TEST_IDLE_MS: "400", TEST_PROBE_MS: "100" });
  const c = await client(env);
  c.write("pid\n");
  const pid = Number(await c.line());
  c.child.stdin.end();
  await c.exited;
  const deadline = Date.now() + 8_000;
  while (existsSync(keeperPaths(root, KEY).socket) && Date.now() < deadline) await sleep(100);
  assert.equal(existsSync(keeperPaths(root, KEY).socket), false, "the idle keeper removed its socket");
  await waitUntilGone(pid);

  const busy = await client(env);
  busy.write("work\n");
  assert.equal(await busy.line(), "started");
  busy.write("pid\n");
  const busyPid = Number(await busy.line());
  busy.child.stdin.end();
  await busy.exited;
  await sleep(1_500);
  process.kill(busyPid, 0); // still alive: a task child process is running
  assert.ok(existsSync(keeperPaths(root, KEY).socket));
});

test("the hard cap ends a keeper even when work is running", async (t) => {
  const { root, env } = await fixture(t, { TEST_IDLE_MS: "100000", TEST_MAX_MS: "6000", TEST_PROBE_MS: "100" });
  const c = await client(env);
  c.write("work\n");
  await c.line();
  c.child.stdin.end();
  await c.exited;
  const deadline = Date.now() + 8_000;
  while (existsSync(keeperPaths(root, KEY).socket) && Date.now() < deadline) await sleep(100);
  assert.equal(existsSync(keeperPaths(root, KEY).socket), false);
});

test("--keeper-stop ends the keeper; with none running it is a no-op", async (t) => {
  const { root, env } = await fixture(t);
  assert.equal(await runBridge(env, "--keeper-stop").exited, 0);
  const c = await client(env);
  c.write("pid\n");
  const pid = Number(await c.line());
  const stop = runBridge(env, "--keeper-stop");
  assert.equal(await stop.exited, 0);
  await c.exited;
  const deadline = Date.now() + 8_000;
  while (existsSync(keeperPaths(root, KEY).socket) && Date.now() < deadline) await sleep(100);
  assert.equal(existsSync(keeperPaths(root, KEY).socket), false);
  await waitUntilGone(pid);
});

test("keys are validated and derived per installation and SSH connection group", () => {
  assert.equal(parseKeeperKey("../../etc"), undefined);
  assert.equal(parseKeeperKey("ABC"), undefined);
  assert.equal(parseKeeperKey(KEY), KEY);
  assert.notEqual(deriveKeeperKey("a", "g"), deriveKeeperKey("b", "g"));
  assert.notEqual(deriveKeeperKey("a", "g1"), deriveKeeperKey("a", "g2"));
  assert.equal(deriveKeeperKey("a", "g"), deriveKeeperKey("a", "g"));
  assert.ok(keeperPaths("/x".repeat(60), KEY, {}).socket.length <= KEEPER_MAX_SOCKET_PATH, "a long home no longer throws: the socket moves to a short folder");
});

// A long remote home (or TMPDIR) must not break the keeper: the socket moves to a short private per-user folder.
const LONG_HOME = (root: string) => join(root, "h".repeat(200));

test("a 200-character home path gets a short, per-home socket path and keeps the rest under the home", () => {
  const home = LONG_HOME("/tmp/kp-long");
  const paths = keeperPaths(home, KEY, {});
  assert.ok(paths.socket.length <= KEEPER_MAX_SOCKET_PATH, `${paths.socket.length} bytes`);
  assert.match(paths.socket, new RegExp(`^/tmp/orvlet-${process.getuid?.() ?? "user"}/[a-f0-9]{24}\\.sock$`, "u"));
  assert.equal(paths.socketDir, `/tmp/orvlet-${process.getuid?.() ?? "user"}`);
  assert.ok(paths.dir.startsWith(home) && paths.meta.startsWith(home) && paths.log.startsWith(home));
  assert.deepEqual(keeperPaths(home, KEY, {}), paths, "stable for the same home and key");
  assert.notEqual(keeperPaths(`${home}x`, KEY, {}).socket, paths.socket, "another home gets another socket");
  assert.notEqual(keeperPaths(home, deriveKeeperKey("test-install", "other"), {}).socket, paths.socket);
  // $XDG_RUNTIME_DIR is used when it is absolute and short; a long one is ignored (never TMPDIR).
  assert.equal(keeperPaths(home, KEY, { XDG_RUNTIME_DIR: "/run/user/501" }).socketDir, "/run/user/501/orvlet");
  assert.equal(keeperPaths(home, KEY, { XDG_RUNTIME_DIR: `/run/${"x".repeat(150)}`, TMPDIR: `/var/${"t".repeat(150)}` }).socketDir, `/tmp/orvlet-${process.getuid?.() ?? "user"}`);
  // A short home keeps today's address (existing keepers stay reachable).
  const short = keeperPaths("/tmp/kp-short", KEY, {});
  assert.equal(short.socket, join("/tmp/kp-short", "keeper", `${KEY}.sock`));
  assert.equal(short.socketDir, undefined);
});

test("the short socket folder must be a private plain folder of this user (never a link, never open to others)", async (t) => {
  const base = await mkdtemp(join("/tmp", "kd-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const fresh = join(base, "fresh");
  await ensureKeeperSocketDir(fresh);
  assert.equal((await stat(fresh)).mode & 0o777, 0o700);
  const open = join(base, "open");
  await mkdir(open, { mode: 0o777 });
  await ensureKeeperSocketDir(open);
  assert.equal((await stat(open)).mode & 0o777, 0o700, "an own folder left open is closed");
  await mkdir(join(base, "elsewhere"));
  await symlink(join(base, "elsewhere"), join(base, "link"));
  await assert.rejects(ensureKeeperSocketDir(join(base, "link")), /not a plain folder/u);
  await writeFile(join(base, "file"), "x");
  await assert.rejects(ensureKeeperSocketDir(join(base, "file")), /EEXIST|not a plain folder|ENOTDIR/u);
});

test("a keeper runs with a 200-character home: private short socket, rejoin works, stale sockets are cleaned", async (t) => {
  const outer = await mkdtemp(join("/tmp", "kl-"));
  const home = LONG_HOME(outer);
  await mkdir(home, { recursive: true });
  const env = { ...process.env, NODE_OPTIONS: "--import tsx", ORVLET_SERVER_RUNTIME_ROOT: home, XDG_RUNTIME_DIR: "" };
  const paths = keeperPaths(home, KEY, env);
  assert.ok(paths.socketDir && paths.socket.length <= KEEPER_MAX_SOCKET_PATH);
  // A socket file left by a killed keeper of another home: it must be removed when this keeper starts.
  await ensureKeeperSocketDir(paths.socketDir);
  const stale = join(paths.socketDir, `${"0".repeat(24)}.sock`);
  const holder = spawn(process.execPath, ["-e", `require("node:net").createServer().listen(${JSON.stringify(stale)}, () => console.log("up"))`], { stdio: "pipe" });
  await new Promise((resolve) => holder.stdout.once("data", resolve));
  holder.kill("SIGKILL");
  await sleep(200);
  assert.ok(existsSync(stale), "the killed process left its socket file");
  t.after(async () => {
    await runBridge(env, "--keeper-stop").exited.catch(() => undefined);
    await rm(outer, { recursive: true, force: true });
    await rm(paths.socket, { force: true });
  });
  const first = await client(env);
  assert.equal((await stat(paths.socketDir)).mode & 0o777, 0o700);
  assert.equal((await stat(paths.socket)).mode & 0o777, 0o600);
  assert.equal((await stat(paths.dir)).mode & 0o777, 0o700);
  assert.equal(existsSync(stale), false, "the stale socket was cleaned up");
  first.write("ping\n");
  assert.equal(await first.line(), "echo:ping");
  first.child.stdin.end();
  await first.exited;
  const second = await client(env);
  assert.equal(second.hello.keeper.resumed, true, "the keeper kept running and was rejoined through the short socket");
  second.child.stdin.end();
  await second.exited;
  assert.equal(await pruneStaleKeeperSockets(paths.socketDir, paths.socket), 0, "a live keeper's socket is never pruned");
});
