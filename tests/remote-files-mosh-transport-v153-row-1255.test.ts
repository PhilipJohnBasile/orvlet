import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MOSH_SERVER_STARTUP_MAX_BYTES,
  moshLocale,
  moshServerStopCommand,
  openMoshServer,
  parseMoshConnectRecord,
  resolveMoshAddress,
  spawnMoshClient,
  spawnMoshClientPty,
  type MoshPtySpawner,
} from "../packages/server/src/remote/files/moshTransport-v153-row-1255.ts";
import type { Client as SSHClient, ClientChannel } from "ssh2";

const key = "UAkFedSsVJs2LfMeKyQB5g";

test("Mosh direct UDP address resolution accepts IP literals and prefers IPv4 DNS answers", async () => {
  let lookupCount = 0;
  assert.equal(await resolveMoshAddress("192.0.2.10", async () => { lookupCount += 1; return []; }), "192.0.2.10");
  assert.equal(await resolveMoshAddress("2001:db8::10", async () => { lookupCount += 1; return []; }), "2001:db8::10");
  assert.equal(lookupCount, 0, "literal IPs do not require DNS");
  assert.equal(
    await resolveMoshAddress("server.example.test", async () => [
      { address: "2001:db8::2", family: 6 },
      { address: "192.0.2.2", family: 4 },
    ]),
    "192.0.2.2",
  );
  await assert.rejects(resolveMoshAddress("unresolved.example.test", async () => []), /could not be resolved/u);
  await assert.rejects(resolveMoshAddress("bad\nhost", async () => []), /address is invalid/u);
});

function fakeSshClient(onExec: (command: string, channel: EventEmitter & { stderr: EventEmitter; close(): void }) => void): SSHClient {
  return {
    exec(command: string, callback: (error: Error | undefined, channel: ClientChannel) => void) {
      const channel = Object.assign(new EventEmitter(), {
        stderr: new EventEmitter(),
        close() {
          channel.emit("close");
        },
      });
      callback(undefined, channel as unknown as ClientChannel);
      onExec(command, channel);
      return this;
    },
  } as unknown as SSHClient;
}

test("Mosh bootstrap parses one valid port and 128-bit session key", () => {
  assert.deepEqual(parseMoshConnectRecord(`mosh-server (mosh 1.4.0)\r\nMOSH CONNECT 60001 ${key}\r\n[detached]\r\n`), {
    port: 60001,
    key,
  });
});

test("Mosh bootstrap rejects malformed, duplicate, out-of-range, and oversized records", () => {
  for (const output of [
    "",
    `MOSH CONNECT 60001 ${key} extra\n`,
    `MOSH CONNECT 0 ${key}\n`,
    `MOSH CONNECT 65536 ${key}\n`,
    `MOSH CONNECT 60001 ${"!".repeat(22)}\n`,
    `MOSH CONNECT 60001 ${key}\nMOSH CONNECT 60002 ${key}\n`,
  ]) {
    assert.throws(() => parseMoshConnectRecord(output), /Mosh server/u);
  }
  assert.throws(() => parseMoshConnectRecord(`${"x".repeat(MOSH_SERVER_STARTUP_MAX_BYTES)}\n`), /exceeded 4 KiB/u);
});

test("Mosh server bootstrap uses bounded SSH capture without exposing the key in errors", async () => {
  let commandSeen = "";
  const result = await openMoshServer(
    fakeSshClient((command, channel) => {
      commandSeen = command;
      channel.emit("data", Buffer.from(`MOSH CONNECT 60001 ${key}\n`));
      channel.emit("exit", 0);
      channel.emit("close");
    }),
    "env MOSH_SERVER_NETWORK_TMOUT=604800 /usr/bin/mosh-server new -s -c 256",
  );
  assert.equal(result.key, key);
  assert.equal(commandSeen, "env MOSH_SERVER_NETWORK_TMOUT=604800 /usr/bin/mosh-server new -s -c 256");

  await assert.rejects(
    openMoshServer(
      fakeSshClient((_command, channel) => {
        channel.emit("data", Buffer.from(`${"x".repeat(MOSH_SERVER_STARTUP_MAX_BYTES + 1)}\n`));
      }),
      "mosh-server new",
      { timeoutMs: 50 },
    ),
    (error: Error) => error.message.includes("4 KiB") && !error.message.includes(key),
  );
});

test("Mosh server bootstrap times out and closes a stalled SSH channel", async () => {
  let closed = false;
  const client = fakeSshClient((_command, channel) => {
    channel.close = () => {
      closed = true;
      channel.emit("close");
    };
  });
  await assert.rejects(openMoshServer(client, "mosh-server new", { timeoutMs: 10 }), /timed out/u);
  assert.equal(closed, true);
});

test("Mosh server bootstrap can be cancelled by its Local Host owner", async () => {
  let closed = false;
  let finishBootstrap!: (output: string) => void;
  const controller = new AbortController();
  const client = fakeSshClient((_command, channel) => {
    channel.close = () => {
      closed = true;
      channel.emit("close");
    };
    finishBootstrap = (output) => {
      channel.emit("data", Buffer.from(output));
      channel.emit("exit", 0);
      channel.emit("close");
    };
  });
  const opening = openMoshServer(client, "mosh-server new", { signal: controller.signal });
  controller.abort();
  await assert.rejects(opening, /cancelled/u);
  assert.equal(closed, true);
  finishBootstrap(`MOSH CONNECT 60001 ${key}\n`);
});

test("Mosh client receives the session key only through its environment in a sized PTY", () => {
  let invocation: { file: string; args: string[]; options: Parameters<MoshPtySpawner>[2] } | undefined;
  const pty = { pid: 52 } as ReturnType<MoshPtySpawner>;
  const spawn: MoshPtySpawner = (file, args, options) => {
    invocation = { file, args, options };
    return pty;
  };
  assert.equal(
    spawnMoshClientPty({ clientPath: "/opt/homebrew/bin/mosh-client", host: "example.test", port: 60001, key, cols: 101, rows: 37, locale: "en_US.UTF-8" }, spawn),
    pty,
  );
  assert.deepEqual(invocation, {
    file: "/opt/homebrew/bin/mosh-client",
    args: ["example.test", "60001"],
    options: { name: "xterm-256color", cols: 101, rows: 37, env: { MOSH_KEY: key, TERM: "xterm-256color", LC_ALL: "en_US.UTF-8" } },
  });
  assert.equal(invocation!.args.includes(key), false);
});

test("Mosh client launch validates its address, executable, port, and key before spawning", () => {
  const spawn = (() => assert.fail("invalid input must not spawn a process")) as unknown as MoshPtySpawner;
  const valid = { clientPath: "/usr/bin/mosh-client", host: "host", port: 60001, key, cols: 80, rows: 24 };
  assert.throws(() => spawnMoshClientPty({ ...valid, clientPath: "mosh-client" }, spawn), /path is invalid/u);
  assert.throws(() => spawnMoshClientPty({ ...valid, host: "bad\nhost" }, spawn), /address is invalid/u);
  assert.throws(() => spawnMoshClientPty({ ...valid, port: 0 }, spawn), /port is invalid/u);
  assert.throws(() => spawnMoshClientPty({ ...valid, key: "not-a-key" }, spawn), /key is invalid/u);
});

test("the real PTY adapter preserves terminal I/O, resize, and process exit", { skip: process.platform === "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mosh-client-"));
  const client = join(dir, "mosh-client-fixture");
  try {
    await writeFile(client, "#!/bin/sh\nsleep 0.05\n[ \"$MOSH_KEY\" = \"UAkFedSsVJs2LfMeKyQB5g\" ] && printf 'KEY_OK\\n'\nwhile IFS= read -r line; do printf 'ECHO:%s\\n' \"$line\"; [ \"$line\" = exit ] && exit 0; done\n");
    await chmod(client, 0o755);
    const pty = await spawnMoshClient({ clientPath: client, host: "127.0.0.1", port: 60001, key, cols: 80, rows: 24 });
    const output: string[] = [];
    const seen = (predicate: (text: string) => boolean) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          subscription.dispose();
          reject(new Error(`Timed out waiting for PTY data; received: ${output.join("")}`));
        }, 2_000);
        const subscription = pty.onData((text) => {
          output.push(text);
          if (!predicate(output.join(""))) return;
          clearTimeout(timer);
          subscription.dispose();
          resolve();
        });
      });
    const ready = seen((text) => text.includes("KEY_OK"));
    await ready;
    pty.resize(100, 40);
    const echoed = seen((text) => text.includes("ECHO:hello"));
    pty.write("hello\n");
    await echoed;
    const exited = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("PTY process did not exit")), 2_000);
      pty.onExit(({ exitCode }) => {
        clearTimeout(timer);
        if (exitCode === 0) resolve();
        else reject(new Error(`PTY process exited with ${exitCode}`));
      });
    });
    pty.write("exit\n");
    await exited;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Mosh gets a UTF-8 locale, reports mosh-server's own reason and stops only a mosh-server PID", () => {
  assert.equal(moshLocale({ LANG: "de_DE.UTF-8" }), "de_DE.UTF-8");
  assert.equal(moshLocale({ LC_ALL: "fr_FR.utf8", LANG: "de_DE.UTF-8" }), "fr_FR.utf8");
  assert.equal(moshLocale({ LANG: "C" }), "en_US.UTF-8", "a non-UTF-8 locale falls back");
  assert.equal(moshLocale({ LANG: "en_US.UTF-8; rm -rf /" }), "en_US.UTF-8", "an unsafe value is never passed on");
  assert.equal(moshLocale({}), "en_US.UTF-8");
  assert.equal(moshServerStopCommand(4242), `c=$(ps -p 4242 -o comm= 2>/dev/null); case "$c" in *mosh-server*) kill -TERM 4242 2>/dev/null;; esac; true`);
  assert.throws(() => moshServerStopCommand(1));
  assert.throws(() => moshServerStopCommand(Number.NaN));
});

test("Mosh bootstrap reports mosh-server's own reason and reads the detached server PID", async () => {
  await assert.rejects(
    openMoshServer(
      fakeSshClient((_command, channel) => {
        channel.stderr.emit("data", Buffer.from("mosh-server needs a UTF-8 native locale to run.\n\x1b[31mUnfortunately\x1b[0m...\n"));
        channel.emit("exit", 1);
        channel.emit("close");
      }),
      "mosh-server new",
    ),
    (error: Error) => /exited before returning its connect record: mosh-server needs a UTF-8 native locale to run\./u.test(error.message) && !error.message.includes("\x1b"),
  );
  const started = await openMoshServer(
    fakeSshClient((_command, channel) => {
      channel.emit("data", Buffer.from(`\r\nMOSH CONNECT 60001 ${key}\r\n`));
      channel.stderr.emit("data", Buffer.from("\n[mosh-server detached, pid = 4242]\n"));
      channel.emit("exit", 0);
      channel.emit("close");
    }),
    "mosh-server new",
  );
  assert.deepEqual(started, { port: 60001, key, serverPid: 4242 });
});
