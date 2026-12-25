// Run with: ORVLET_TEST_SSHD=1 pnpm exec tsx --test tests/remote-files-terminal.test.ts
// The Remote Files terminal on a real unprivileged sshd (specs/remote-files.md, "Remote terminal
// and resilient connections"): OSC 7 folder tracking both ways, `cd` only at the prompt, and a
// persistent GNU screen shell plus a tunnel that survive a killed connection while the Host
// reconnects on its own.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { connect as netConnect, createServer } from "node:net";
import { join } from "node:path";
import { userInfo } from "node:os";
import { promisify } from "node:util";
import test from "node:test";
import { parseSshHostKeyError, type RemoteFilesSessionView } from "../packages/shared/src/index.ts";
import { SshKnownHosts } from "../packages/shared/src/node.ts";
import { RemoteFilesService } from "../packages/server/src/remote/files/remoteFilesService.ts";
import { sshdAvailable, startTestSshd, withoutSshAgent } from "./support/unprivilegedSshd.ts";

const exec = promisify(execFile);
const enabled = process.env.ORVLET_TEST_SSHD === "1" && sshdAvailable;

function waitFor<T>(label: string, check: () => T | undefined, timeoutMs = 20_000): Promise<T> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const value = check();
      if (value !== undefined && value !== false) return resolve(value);
      if (Date.now() - started > timeoutMs) return reject(new Error(`Timed out waiting for ${label}`));
      setTimeout(tick, 50);
    };
    tick();
  });
}

function echoRoundTrip(port: number, payload: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(port, "127.0.0.1", () => socket.write(payload));
    const chunks: Buffer[] = [];
    let received = 0;
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      received += chunk.length;
      if (received >= payload.length) {
        socket.end();
        resolve(Buffer.concat(chunks));
      }
    });
    socket.on("error", reject);
  });
}

test("remote terminal: folder tracking and a persistent shell across a dropped connection", { skip: !enabled, timeout: 180_000 }, async () => {
  const sshd = await startTestSshd();
  const echo = createServer((socket) => socket.pipe(socket));
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  const echoPort = (echo.address() as { port: number }).port;
  const service = new RemoteFilesService({
    storageDir: join(sshd.dir, "orvlet", "remote-files"),
    knownHosts: new SshKnownHosts({ orvletStorePath: join(sshd.dir, "orvlet", "known_hosts"), readOnlyFiles: [] }),
  });
  const screenNames: string[] = [];
  try {
    await withoutSshAgent(async () => {
      const home = await realpath(sshd.home);
      const endpoint = await service.saveEndpoint({ name: "Terminal test", kind: "sftp", host: "127.0.0.1", port: sshd.port, username: userInfo().username, privateKeyPath: sshd.clientKey, initialPath: home });
      const refused = await service.connect({ endpointId: endpoint.id }).catch((error: Error) => parseSshHostKeyError(error.message));
      const session = await service.connect({ endpointId: endpoint.id, confirmedHostKeys: [{ host: "127.0.0.1", port: sshd.port, fingerprint: (refused as { problem: { fingerprint: string } }).problem.fingerprint }] });
      const sessions: RemoteFilesSessionView[][] = [];
      service.onDidChangeSessions((next) => sessions.push(next));

      // 1. Folder tracking in a plain shell.
      const plain = await service.openShell({ sessionId: session.sessionId, cols: 100, rows: 30, cwd: home, persistent: false, trackDirectory: true });
      assert.equal(plain.multiplexer, null);
      let output = "";
      const cwds: string[] = [];
      service.onDynamicShellData(plain.id)((data) => (output += data));
      service.onDynamicShellCwd(plain.id)((path) => cwds.push(path));
      await waitFor("the shell to report its folder", () => cwds.includes(home) || undefined);
      await service.writeShell({ id: plain.id, data: "cd /usr/bin\n" });
      await waitFor("the terminal cd to be reported", () => cwds.at(-1) === "/usr/bin" || undefined);
      assert.deepEqual(await service.changeShellDirectory({ id: plain.id, path: home }), { sent: true }, "at the prompt, the browser's folder is typed as cd");
      await waitFor("the browser folder to reach the shell", () => cwds.at(-1) === home || undefined);
      await service.writeShell({ id: plain.id, data: "sleep 2\n" });
      assert.deepEqual(await service.changeShellDirectory({ id: plain.id, path: "/usr" }), { sent: false }, "nothing is typed while a program runs");
      await service.closeShell({ id: plain.id });
      // oxlint-disable-next-line eslint(no-control-regex)
      assert.match(output, /\x1b\]7;file:\/\//u);

      // 2. A persistent shell (GNU screen on this server) and a tunnel survive a killed connection.
      const persistent = await service.openShell({ sessionId: session.sessionId, cols: 100, rows: 30, persistent: true, trackDirectory: true });
      assert.equal(persistent.multiplexer, "screen");
      screenNames.push(`orvlet-${persistent.id.slice(0, 8)}`);
      let persistentOutput = "";
      const statuses: string[] = [];
      let exited: number | null = null;
      service.onDynamicShellData(persistent.id)((data) => (persistentOutput += data));
      service.onDynamicShellStatus(persistent.id)((status) => statuses.push(status));
      service.onDynamicShellExit(persistent.id)((code) => (exited = code));
      const persistentCwds: string[] = [];
      service.onDynamicShellCwd(persistent.id)((path) => persistentCwds.push(path));
      await waitFor("the screen shell prompt", () => persistentCwds.length > 0 || undefined).catch((error: Error) => {
        throw new Error(`${error.message}; output: ${JSON.stringify(persistentOutput.slice(-1500))}`);
      });
      await service.writeShell({ id: persistent.id, data: "export ORVLET_MARK=survived-$((40+2))\n" });
      await new Promise((resolve) => setTimeout(resolve, 500));
      const forward = await service.startPortForward({ sessionId: session.sessionId, kind: "local", bindPort: 0, destinationHost: "127.0.0.1", destinationPort: echoPort });
      const payload = randomBytes(1024);
      assert.deepEqual(await echoRoundTrip(forward.bindPort, payload), payload);

      // Kill the server-side process of our SSH connection (the network "drops").
      // The connection is served by an sshd-session monitor and its unprivileged child (which holds
      // the socket); kill both, but not the shell or screen processes below them.
      const children: string[] = [];
      let frontier = [String(sshd.processPid())];
      while (frontier.length > 0) {
        const next: string[] = [];
        for (const parent of frontier) {
          const { stdout } = await exec("pgrep", ["-P", parent]).catch(() => ({ stdout: "" }));
          for (const pid of stdout.split(/\s+/u).filter(Boolean)) {
            const { stdout: command } = await exec("ps", ["-o", "command=", "-p", pid]).catch(() => ({ stdout: "" }));
            if (/sshd/u.test(command)) {
              children.push(pid);
              next.push(pid);
            }
          }
        }
        frontier = next;
      }
      assert.ok(children.length >= 1, "the connection has a server-side process");
      for (const pid of children) process.kill(Number(pid), "SIGKILL");

      await waitFor("the Host to start reconnecting", () => sessions.some((list) => list[0]?.status === "reconnecting") || undefined);
      await waitFor("the Host to reconnect", () => sessions.at(-1)?.[0]?.status === "connected" || undefined);
      await waitFor("the screen session to be reattached", () => statuses.includes("reconnected") || undefined);
      assert.equal(exited, null, "the persistent shell did not end");
      persistentOutput = "";
      await service.writeShell({ id: persistent.id, data: "echo \"mark=$ORVLET_MARK\"\n" });
      await waitFor("the shell variable from before the drop", () => /mark=survived-42/u.test(persistentOutput) || undefined);
      assert.deepEqual(await echoRoundTrip(forward.bindPort, payload), payload, "the tunnel is back on the same port");
      const views = await service.listPortForwards();
      assert.equal(views[0]?.bindPort, forward.bindPort);
      assert.equal(views[0]?.state, "active");

      // Closing the tab ends the screen session on the server.
      await service.closeShell({ id: persistent.id });
      await new Promise((resolve) => setTimeout(resolve, 500));
      const screens = await exec("pgrep", ["-f", `SCREEN -D -R -S ${screenNames[0]}`]).then((result) => result.stdout.trim(), () => "");
      assert.equal(screens, "", "no screen session is left running");
      await service.disconnect({ sessionId: session.sessionId });
    });
  } finally {
    await service.dispose();
    for (const name of screenNames) await exec("pkill", ["-f", `SCREEN -D -R -S ${name}`]).catch(() => undefined);
    echo.close();
    await sshd.stop();
  }
});

test("follow-folders cannot be used to inject input into the shell", { skip: !enabled, timeout: 120_000 }, async () => {
  // Ported from the independent P15 review probe (terminal-inject-probe).
  const sshd = await startTestSshd();
  const service = new RemoteFilesService({
    storageDir: join(sshd.dir, "orvlet", "remote-files"),
    knownHosts: new SshKnownHosts({ orvletStorePath: join(sshd.dir, "orvlet", "known_hosts"), readOnlyFiles: [] }),
  });
  try {
    await withoutSshAgent(async () => {
      const home = await realpath(sshd.home);
      const endpoint = await service.saveEndpoint({ name: "Injection", kind: "sftp", host: "127.0.0.1", port: sshd.port, username: userInfo().username, privateKeyPath: sshd.clientKey, initialPath: home });
      const refused = await service.connect({ endpointId: endpoint.id }).catch((error: Error) => parseSshHostKeyError(error.message));
      const session = await service.connect({ endpointId: endpoint.id, confirmedHostKeys: [{ host: "127.0.0.1", port: sshd.port, fingerprint: (refused as { problem: { fingerprint: string } }).problem.fingerprint }] });
      const shell = await service.openShell({ sessionId: session.sessionId, cols: 120, rows: 30, cwd: home, persistent: false, trackDirectory: true });
      const cwds: string[] = [];
      service.onDynamicShellCwd(shell.id)((path) => cwds.push(path));
      await waitFor("the prompt", () => cwds.includes(home) || undefined);

      // 1. A folder name with Ctrl-C and CR would abort the typed cd and run a command: never typed.
      const evil = join(home, "x\x03 touch INJECTED\r#");
      await mkdir(evil);
      assert.deepEqual(await service.changeShellDirectory({ id: shell.id, path: evil }), { sent: false });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.equal(existsSync(join(home, "INJECTED")), false, "no command ran");

      // 2. A program that prints an OSC 7 report and reads a line never receives a cd.
      const captured = join(home, "captured.txt");
      await service.writeShell({ id: shell.id, data: ` printf '\\033]7;file://h/tmp\\007'; IFS= read -r line; printf '%s' "$line" > ${captured}\n` });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.equal(cwds.includes("/tmp"), false, "a foreign OSC 7 report does not move the pane");
      assert.deepEqual(await service.changeShellDirectory({ id: shell.id, path: "/usr/share" }), { sent: false }, "not at the prompt");
      await service.writeShell({ id: shell.id, data: "typed-by-user\n" });
      await waitFor("the program to finish", () => existsSync(captured) || undefined);
      assert.equal(await readFile(captured, "utf8"), "typed-by-user", "the program only got the user's input");

      // Back at the prompt, a normal folder still follows.
      await waitFor("the prompt again", () => cwds.length > 0 || undefined);
      assert.deepEqual(await service.changeShellDirectory({ id: shell.id, path: "/usr/bin" }), { sent: true });
      await waitFor("the cd to be reported", () => cwds.at(-1) === "/usr/bin" || undefined);
      await service.closeShell({ id: shell.id });
      await service.disconnect({ sessionId: session.sessionId });
    });
  } finally {
    await service.dispose();
    await sshd.stop();
  }
});
