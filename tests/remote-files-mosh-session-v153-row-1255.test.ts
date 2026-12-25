import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { IPty } from "node-pty";
import type { ClientChannel, Client as SSHClient } from "ssh2";
import { RemoteShells } from "../packages/server/src/remote/files/remoteShells.ts";
import { moshLocale, type MoshClientPtyOptions } from "../packages/server/src/remote/files/moshTransport-v153-row-1255.ts";

const sessionId = "ssh-session";
const key = "UAkFedSsVJs2LfMeKyQB5g";

class TestEmitter<T> {
  private readonly listeners = new Set<(value: T) => void>();
  readonly event = (listener: (value: T) => void) => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };
  fire(value: T): void {
    for (const listener of this.listeners) listener(value);
  }
}

class FakePty {
  readonly data = new TestEmitter<string>();
  readonly exit = new TestEmitter<{ exitCode: number; signal?: number }>();
  readonly onData = this.data.event;
  readonly onExit = this.exit.event;
  readonly writes: string[] = [];
  readonly sizes: Array<[number, number]> = [];
  killed = false;
  write(value: string): void { this.writes.push(value); }
  resize(cols: number, rows: number): void { this.sizes.push([cols, rows]); }
  kill(): void { this.killed = true; this.exit.fire({ exitCode: 0 }); }
}

function fakeSsh(output: string, commands: string[]): SSHClient {
  return {
    exec(command: string, callback: (error: Error | undefined, channel: ClientChannel) => void) {
      commands.push(command);
      const channel = Object.assign(new EventEmitter(), {
        stderr: new EventEmitter(),
        close() { channel.emit("close"); },
      });
      callback(undefined, channel as unknown as ClientChannel);
      queueMicrotask(() => {
        channel.emit("data", Buffer.from(output));
        channel.emit("exit", 0);
        channel.emit("close");
      });
      return this;
    },
  } as unknown as SSHClient;
}

test("RemoteShells owns Mosh PTY I/O and leaves its UDP session alive through SSH reconnect", async () => {
  const commands: string[] = [];
  const pty = new FakePty();
  let clientOptions: MoshClientPtyOptions | undefined;
  const shells = new RemoteShells(async (options) => {
    clientOptions = options;
    return pty as unknown as IPty;
  });
  const opened = await shells.open(fakeSsh(`MOSH CONNECT 60001 ${key}\n`, commands), sessionId, {
    cols: 80,
    rows: 24,
    persistent: false,
    trackDirectory: true,
    transport: "mosh",
    moshClientPath: "/opt/homebrew/bin/mosh-client",
    moshServerPath: "/usr/bin/mosh-server",
    moshHost: "192.0.2.10",
  });
  assert.equal(opened.transport, "mosh");
  assert.equal(opened.multiplexer, null);
  assert.equal(commands.length, 1);
  assert.match(commands[0]!, /MOSH_SERVER_NETWORK_TMOUT=604800 '\/usr\/bin\/mosh-server' new -s -c 256 -l 'LC_ALL=[A-Za-z0-9_.@-]+' --/u);
  assert.match(commands[0]!, /exec "\$\{SHELL:-\/bin\/sh\}" -l/u);
  assert.doesNotMatch(commands[0]!, new RegExp(key, "u"));
  assert.deepEqual(clientOptions, {
    clientPath: "/opt/homebrew/bin/mosh-client",
    host: "192.0.2.10",
    port: 60001,
    key,
    cols: 80,
    rows: 24,
    locale: moshLocale(),
  });

  const output: string[] = [];
  const cwd: string[] = [];
  const statuses: string[] = [];
  shells.onData(opened.id)((text) => output.push(text));
  shells.onCwd(opened.id)((path) => cwd.push(path));
  shells.onStatus(opened.id)((status) => statuses.push(status));
  pty.data.fire("Mosh shell ready\r\n");
  assert.deepEqual(output, ["Mosh shell ready\r\n"]);
  const setup = pty.writes[0]!;
  const token = /orvlet-([0-9a-f]{32})/u.exec(setup)?.[1];
  assert.ok(token, "the folder hook gets a per-shell token");
  pty.data.fire(`\u001b]7;file://orvlet-${token}/tmp\u0007`);
  assert.deepEqual(cwd, ["/tmp"]);
  assert.equal(shells.changeDirectory(opened.id, "/var"), true);
  assert.match(pty.writes[1]!, /cd -- '\/var'/u);
  shells.write(opened.id, "echo hello\n");
  shells.resize(opened.id, 100, 36);
  assert.equal(pty.writes[2], "echo hello\n");
  assert.deepEqual(pty.sizes, [[100, 36]]);

  shells.connectionLost(sessionId);
  await shells.reattach(fakeSsh("", commands), sessionId);
  assert.deepEqual(statuses, [], "SSH reconnect does not restart or mark a Mosh UDP session");
  assert.equal(pty.killed, false);
  await shells.close(null, opened.id);
  assert.equal(pty.killed, true, "closing the shell disposes the Local Host PTY");
  assert.equal(shells.sessionIdOf(opened.id), undefined);
});

test("RemoteShells rejects an invalid Mosh bootstrap before spawning its client", async () => {
  const commands: string[] = [];
  let spawned = false;
  const shells = new RemoteShells(async () => {
    spawned = true;
    throw new Error("must not spawn");
  });
  await assert.rejects(
    shells.open(fakeSsh("MOSH CONNECT 60001 invalid-key\n", commands), sessionId, {
      cols: 80,
      rows: 24,
      persistent: false,
      trackDirectory: false,
      transport: "mosh",
      moshClientPath: "/usr/bin/mosh-client",
      moshServerPath: "/usr/bin/mosh-server",
      moshHost: "127.0.0.1",
    }),
    /invalid connect record/u,
  );
  assert.equal(spawned, false);
});

test("RemoteShells kills a Mosh PTY that finishes spawning after its owner closes", async () => {
  const commands: string[] = [];
  const pty = new FakePty();
  let releaseSpawn!: (pty: IPty) => void;
  const spawnGate = new Promise<IPty>((resolve) => { releaseSpawn = resolve; });
  let markSpawnStarted!: () => void;
  const spawnStarted = new Promise<void>((resolve) => { markSpawnStarted = resolve; });
  const shells = new RemoteShells(async () => {
    markSpawnStarted();
    return spawnGate;
  });
  const opening = shells.open(fakeSsh(`MOSH CONNECT 60001 ${key}\n`, commands), sessionId, {
    cols: 80,
    rows: 24,
    persistent: false,
    trackDirectory: false,
    transport: "mosh",
    moshClientPath: "/usr/bin/mosh-client",
    moshServerPath: "/usr/bin/mosh-server",
    moshHost: "127.0.0.1",
  });

  await spawnStarted;
  await shells.closeSession(null, sessionId);
  releaseSpawn(pty as unknown as IPty);
  await assert.rejects(opening, /terminal closed while starting Mosh/u);
  assert.equal(pty.killed, true, "a late PTY is killed instead of escaping Local Host ownership");
});

test("RemoteShells aborts an unfinished SSH bootstrap when its owner closes", async () => {
  const keyCommands: string[] = [];
  let channelClosed = false;
  let announceBootstrap!: () => void;
  const bootstrapStarted = new Promise<void>((resolve) => { announceBootstrap = resolve; });
  const channel = Object.assign(new EventEmitter(), {
    stderr: new EventEmitter(),
    close() {
      channelClosed = true;
      channel.emit("close");
    },
  });
  const client = {
    exec(command: string, callback: (error: Error | undefined, opened: ClientChannel) => void) {
      keyCommands.push(command);
      callback(undefined, channel as unknown as ClientChannel);
      announceBootstrap();
      return this;
    },
  } as unknown as SSHClient;
  let spawned = false;
  const shells = new RemoteShells(async () => {
    spawned = true;
    throw new Error("must not spawn after close");
  });
  const opening = shells.open(client, sessionId, {
    cols: 80,
    rows: 24,
    persistent: false,
    trackDirectory: false,
    transport: "mosh",
    moshClientPath: "/usr/bin/mosh-client",
    moshServerPath: "/usr/bin/mosh-server",
    moshHost: "127.0.0.1",
  });

  await bootstrapStarted;
  await shells.closeSession(null, sessionId);
  await assert.rejects(opening, /cancelled/u);
  assert.equal(channelClosed, true, "Local Host closes the one-shot bootstrap channel");
  assert.equal(spawned, false);
  assert.equal(keyCommands.length, 1);
});

test("RemoteShells kills Mosh locally before a slow best-effort multiplexer cleanup", async () => {
  const commands: string[] = [];
  const pty = new FakePty();
  let announceKill!: () => void;
  const killStarted = new Promise<void>((resolve) => { announceKill = resolve; });
  let finishKill!: () => void;
  const client = {
    exec(command: string, callback: (error: Error | undefined, opened: ClientChannel) => void) {
      commands.push(command);
      const channel = Object.assign(new EventEmitter(), {
        stderr: new EventEmitter(),
        close() { channel.emit("close"); },
      });
      callback(undefined, channel as unknown as ClientChannel);
      if (command.startsWith("tmux kill-session")) {
        announceKill();
        finishKill = () => {
          channel.emit("data", Buffer.from("killed\n"));
          channel.emit("close");
        };
      } else {
        queueMicrotask(() => {
          const output = command.startsWith("command -v tmux") ? "/usr/bin/tmux\n" : `MOSH CONNECT 60001 ${key}\n`;
          channel.emit("data", Buffer.from(output));
          channel.emit("exit", 0);
          channel.emit("close");
        });
      }
      return this;
    },
  } as unknown as SSHClient;
  const shells = new RemoteShells(async () => pty as unknown as IPty);
  const opened = await shells.open(client, sessionId, {
    cols: 80,
    rows: 24,
    persistent: true,
    trackDirectory: false,
    transport: "mosh",
    moshClientPath: "/usr/bin/mosh-client",
    moshServerPath: "/usr/bin/mosh-server",
    moshHost: "127.0.0.1",
  });

  const closing = shells.close(client, opened.id);
  assert.equal(pty.killed, true, "a slow SSH cleanup cannot keep the Mosh PTY alive");
  await killStarted;
  assert.match(commands.at(-1) ?? "", /^tmux kill-session/u);
  finishKill();
  await closing;
});

/** An SSH client whose mosh-server start prints a detached PID; other commands answer `answer`. */
function detachingSsh(commands: string[], answer: (command: string) => string = () => ""): SSHClient {
  return {
    exec(command: string, callback: (error: Error | undefined, channel: ClientChannel) => void) {
      commands.push(command);
      const channel = Object.assign(new EventEmitter(), {
        stderr: new EventEmitter(),
        close() { channel.emit("close"); },
      });
      callback(undefined, channel as unknown as ClientChannel);
      queueMicrotask(() => {
        if (command.includes("mosh-server' new")) {
          channel.emit("data", Buffer.from(`MOSH CONNECT 60001 ${key}\n`));
          channel.stderr.emit("data", Buffer.from("\n[mosh-server detached, pid = 4242]\n"));
        } else {
          channel.emit("data", Buffer.from(answer(command)));
        }
        channel.emit("exit", 0);
        channel.emit("close");
      });
      return this;
    },
  } as unknown as SSHClient;
}

const moshOptions = {
  cols: 80,
  rows: 24,
  trackDirectory: false,
  transport: "mosh" as const,
  moshClientPath: "/usr/bin/mosh-client",
  moshServerPath: "/usr/bin/mosh-server",
  moshHost: "127.0.0.1",
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const stopCommands = (commands: string[]) => commands.filter((command) => /kill -TERM 4242/u.test(command) || /-X quit|kill-session/u.test(command));

test("a Mosh terminal whose client dies on its own still stops its detached server over SSH", async () => {
  const commands: string[] = [];
  const pty = new FakePty();
  const client = detachingSsh(commands);
  const shells = new RemoteShells(async () => pty as unknown as IPty, (id) => (id === sessionId ? client : null));
  const opened = await shells.open(client, sessionId, { ...moshOptions, persistent: false });
  const exits: number[] = [];
  shells.onExit(opened.id)((code) => exits.push(code));

  pty.exit.fire({ exitCode: 1, signal: 9 }); // mosh-client crashed or was SIGKILLed
  await settle();
  assert.deepEqual(exits, [1]);
  assert.equal(shells.sessionIdOf(opened.id), undefined, "the ended terminal is removed");
  assert.deepEqual(stopCommands(commands), [`c=$(ps -p 4242 -o comm= 2>/dev/null); case "$c" in *mosh-server*) kill -TERM 4242 2>/dev/null;; esac; true`]);

  await shells.close(client, opened.id); // a late close from the UI is a no-op
  assert.equal(stopCommands(commands).length, 1, "the server is stopped once");
});

test("a persistent Mosh terminal whose client dies also ends its screen session", async () => {
  const commands: string[] = [];
  const pty = new FakePty();
  const client = detachingSsh(commands, (command) => (command.startsWith("command -v tmux") ? "/usr/bin/screen\n" : ""));
  const shells = new RemoteShells(async () => pty as unknown as IPty, () => client);
  const opened = await shells.open(client, sessionId, { ...moshOptions, persistent: true });
  assert.equal(opened.multiplexer, "screen");
  pty.exit.fire({ exitCode: 1 });
  await settle();
  const stops = stopCommands(commands);
  assert.equal(stops.length, 2);
  assert.match(stops[0]!, /kill -TERM 4242/u);
  assert.match(stops[1]!, /^screen -S 'orvlet-[0-9a-f]{8}' -X quit$/u);
});

test("a Mosh client that dies while SSH is reconnecting has its server stopped after the reconnect", async () => {
  const commands: string[] = [];
  const pty = new FakePty();
  const client = detachingSsh(commands);
  let current: SSHClient | null = client;
  const shells = new RemoteShells(async () => pty as unknown as IPty, () => current);
  await shells.open(client, sessionId, { ...moshOptions, persistent: false });
  current = null;
  shells.connectionLost(sessionId);
  pty.exit.fire({ exitCode: 1 });
  await settle();
  assert.equal(stopCommands(commands).length, 0, "no SSH connection yet");
  const reconnected = detachingSsh(commands);
  current = reconnected;
  await shells.reattach(reconnected, sessionId);
  assert.equal(stopCommands(commands).length, 1, "stopped on the reconnected SSH connection");
  await shells.reattach(reconnected, sessionId);
  assert.equal(stopCommands(commands).length, 1, "the queued stop runs once");
});

test("a Mosh client that fails to start does not leave its detached server running", async () => {
  const commands: string[] = [];
  const client = detachingSsh(commands);
  const shells = new RemoteShells(async () => {
    throw new Error("posix_spawnp failed");
  }, () => client);
  await assert.rejects(shells.open(client, sessionId, { ...moshOptions, persistent: false }), /posix_spawnp failed/u);
  assert.equal(stopCommands(commands).length, 1);
});
