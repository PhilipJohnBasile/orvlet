// Run with: ORVLET_TEST_SSHD=1 ORVLET_TEST_MOSH=1 pnpm exec tsx --test tests/remote-files-mosh-live-row-1255.test.ts
// Live Mosh acceptance for Remote Files terminals (specs/remote-files-mosh-v153-row-1255.md, ledger row
// 1255): the installed mosh-server is started over a throwaway unprivileged sshd (own port, host key
// and test key pair; never ~/.ssh or the system sshd), the installed mosh-client runs in a PTY, the
// session survives a suspended UDP peer and a killed SSH bootstrap connection, several Mosh and SSH
// shells share one SSH connection, and closing them leaves no mosh-server or mosh-client running. It
// also kills a mosh-client (its detached server must still be stopped) and runs persistent mode
// under the server's screen (the screen session outlives a lost mosh-server and ends on close).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { userInfo } from "node:os";
import { promisify } from "node:util";
import test from "node:test";
import { parseSshHostKeyError } from "../packages/shared/src/index.ts";
import { SshKnownHosts } from "../packages/shared/src/node.ts";
import { RemoteFilesService } from "../packages/server/src/remote/files/remoteFilesService.ts";
import { sshdAvailable, startTestSshd, withoutSshAgent } from "./support/unprivilegedSshd.ts";

const exec = promisify(execFile);
const moshInstalled = ["/opt/homebrew/bin/mosh-client", "/usr/local/bin/mosh-client"].some((path) => existsSync(path));
const enabled = process.env.ORVLET_TEST_SSHD === "1" && process.env.ORVLET_TEST_MOSH === "1" && sshdAvailable && moshInstalled;

function waitFor<T>(label: string, check: () => T | undefined | false, timeoutMs = 30_000, detail: () => string = () => ""): Promise<T> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const value = check();
      if (value !== undefined && value !== false) return resolve(value);
      if (Date.now() - started > timeoutMs) return reject(new Error(`Timed out waiting for ${label}${detail() ? `: ${detail()}` : ""}`));
      setTimeout(tick, 100);
    };
    tick();
  });
}

async function poll<T>(label: string, check: () => Promise<T | undefined>, timeoutMs = 20_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** PIDs of running processes whose executable name is exactly `name`. */
async function pids(name: string): Promise<number[]> {
  const { stdout } = await exec("pgrep", ["-x", name]).catch(() => ({ stdout: "" }));
  return stdout.split(/\s+/u).filter(Boolean).map(Number);
}

/** The visible text of a terminal stream: escape sequences removed. */
function plain(text: string): string {
  // oxlint-disable-next-line eslint(no-control-regex)
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/gu, "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, "").replace(/\x1b[()][0-9A-Za-z]/gu, "").replace(/\x1b[=>78]/gu, "");
}

test("Mosh terminals: real mosh-server over a test sshd, interruption, several sessions, cleanup", { skip: !enabled, timeout: 240_000 }, async (t) => {
  const serversBefore = new Set(await pids("mosh-server"));
  const clientsBefore = new Set(await pids("mosh-client"));
  const sshd = await startTestSshd();
  const service = new RemoteFilesService({
    storageDir: join(sshd.dir, "orvlet", "remote-files"),
    knownHosts: new SshKnownHosts({ orvletStorePath: join(sshd.dir, "orvlet", "known_hosts"), readOnlyFiles: [] }),
  });
  const ours = async (name: string, before: Set<number>) => (await pids(name)).filter((pid) => !before.has(pid));
  const report: Record<string, unknown> = {};
  try {
    await withoutSshAgent(async () => {
      const home = await realpath(sshd.home);
      const endpoint = await service.saveEndpoint({ name: "Mosh live", kind: "sftp", host: "127.0.0.1", port: sshd.port, username: userInfo().username, privateKeyPath: sshd.clientKey, initialPath: home });
      const refused = await service.connect({ endpointId: endpoint.id }).catch((error: Error) => parseSshHostKeyError(error.message));
      const session = await service.connect({ endpointId: endpoint.id, confirmedHostKeys: [{ host: "127.0.0.1", port: sshd.port, fingerprint: (refused as { problem: { fingerprint: string } }).problem.fingerprint }] });

      const statuses: string[] = [];
      service.onDidChangeSessions((next) => {
        const status = next.find((entry) => entry.sessionId === session.sessionId)?.status;
        if (status) statuses.push(status);
      });

      const availability = await service.moshAvailability({ sessionId: session.sessionId });
      report.availability = availability;
      assert.ok(availability.localClient, availability.explanation);
      assert.equal(availability.serverFound, true, availability.explanation);

      // 1. Three Mosh shells and one SSH shell share the one verified SSH connection.
      const open = async (transport: "mosh" | "ssh", persistent = false) => {
        const shell = await service.openShell({ sessionId: session.sessionId, cols: 100, rows: 30, cwd: home, persistent, trackDirectory: false, transport });
        const state = { id: shell.id, transport: shell.transport, multiplexer: shell.multiplexer, output: "", exit: null as number | null };
        service.onDynamicShellData(shell.id)((data) => (state.output += data));
        service.onDynamicShellExit(shell.id)((code) => (state.exit = code));
        return state;
      };
      const moshShells = [await open("mosh"), await open("mosh"), await open("mosh")];
      const sshShell = await open("ssh");
      assert.deepEqual(moshShells.map((shell) => shell.transport), ["mosh", "mosh", "mosh"]);
      assert.equal(sshShell.transport, "ssh");
      // `mosh-server new` forks: its launching parent and the pre-exec shell child briefly carry the
      // same name, so wait until exactly the detached servers remain, unchanged for one second.
      let previous = "";
      let stableSince = 0;
      const serverPids = await poll("three detached mosh-server processes", async () => {
        const found = (await ours("mosh-server", serversBefore)).sort((a, b) => a - b);
        const key = found.join(",");
        if (key !== previous) {
          previous = key;
          stableSince = Date.now();
          return undefined;
        }
        return found.length === 3 && Date.now() - stableSince >= 1_000 ? found : undefined;
      });
      report.moshServerPids = serverPids;
      assert.equal(serverPids.length, 3, "one mosh-server per Mosh shell");
      assert.equal((await ours("mosh-client", clientsBefore)).length, 3, "one mosh-client per Mosh shell");

      // Each shell keeps its own state.
      for (const [index, shell] of [...moshShells, sshShell].entries()) {
        await service.writeShell({ id: shell.id, data: `export ORVLET_SESSION=s${index}-$((40+2)); echo "ready-$ORVLET_SESSION"\n` });
      }
      for (const [index, shell] of [...moshShells, sshShell].entries()) {
        await waitFor(`shell ${index} to answer`, () => plain(shell.output).includes(`ready-s${index}-42`), 30_000, () => JSON.stringify(plain(shell.output).slice(-400)));
      }

      // 2. Network interruption: the UDP peer (mosh-server of shell 0) is suspended; input typed
      // meanwhile is delivered once it resumes, in the same shell.
      const [first] = moshShells as [typeof moshShells[number]];
      // The server that belongs to shell 0 is its shell's parent process.
      first.output = "";
      await service.writeShell({ id: first.id, data: "echo \"ppid=$PPID\"\n" });
      const ppid = Number((await waitFor("shell 0 parent pid", () => /ppid=(\d+)/u.exec(plain(first.output))?.[1]))!);
      assert.ok(serverPids.includes(ppid), `shell 0 runs under one of our mosh-servers (${ppid})`);
      process.kill(ppid, "SIGSTOP");
      first.output = "";
      try {
        await service.writeShell({ id: first.id, data: "echo \"after-$ORVLET_SESSION\"\n" });
        await waitFor("mosh-client to report the lost contact", () => /Last contact|Connecting/u.test(plain(first.output)), 30_000, () => JSON.stringify(plain(first.output).slice(-400)));
        report.interruptionBanner = /Last contact[^\n]*/u.exec(plain(first.output))?.[0] ?? /Connecting[^\n]*/u.exec(plain(first.output))?.[0];
        assert.equal(plain(first.output).includes("after-s0-42"), false, "nothing is answered while the peer is unreachable");
      } finally {
        process.kill(ppid, "SIGCONT");
      }
      await waitFor("the typed command to run after the interruption", () => plain(first.output).includes("after-s0-42"), 30_000, () => JSON.stringify(plain(first.output).slice(-400)));
      assert.equal(first.exit, null);

      // 3. Killing the SSH bootstrap connection does not end Mosh shells (Mosh owns roaming).
      const sshChildren: string[] = [];
      let frontier = [String(sshd.processPid())];
      while (frontier.length > 0) {
        const next: string[] = [];
        for (const parent of frontier) {
          const { stdout } = await exec("pgrep", ["-P", parent]).catch(() => ({ stdout: "" }));
          for (const pid of stdout.split(/\s+/u).filter(Boolean)) {
            const { stdout: command } = await exec("ps", ["-o", "command=", "-p", pid]).catch(() => ({ stdout: "" }));
            if (/sshd/u.test(command)) {
              sshChildren.push(pid);
              next.push(pid);
            }
          }
        }
        frontier = next;
      }
      assert.ok(sshChildren.length >= 1);
      for (const pid of sshChildren) process.kill(Number(pid), "SIGKILL");
      await sleep(1500);
      for (const [index, shell] of moshShells.entries()) {
        shell.output = "";
        await service.writeShell({ id: shell.id, data: `echo "still-$ORVLET_SESSION"\n` });
        await waitFor(`Mosh shell ${index} after the SSH drop`, () => plain(shell.output).includes(`still-s${index}-42`), 30_000, () => JSON.stringify(plain(shell.output).slice(-400)));
        assert.equal(shell.exit, null);
      }
      report.sshConnectionKilled = sshChildren.length;
      // The Host reconnects the SSH control connection on its own; closing then also stops each
      // detached mosh-server over that connection.
      await waitFor("the SSH session to reconnect", () => statuses.includes("reconnecting") && statuses.at(-1) === "connected", 60_000, () => JSON.stringify(statuses));
      report.sshStatuses = statuses;

      // 4. Closing every shell and disconnecting leaves none of our Mosh processes running.
      for (const shell of [...moshShells, sshShell]) await service.closeShell({ id: shell.id });
      const deadline = Date.now() + 20_000;
      let leftServers = await ours("mosh-server", serversBefore);
      let leftClients = await ours("mosh-client", clientsBefore);
      while ((leftServers.length > 0 || leftClients.length > 0) && Date.now() < deadline) {
        await sleep(250);
        leftServers = await ours("mosh-server", serversBefore);
        leftClients = await ours("mosh-client", clientsBefore);
      }
      report.leftServers = leftServers;
      report.leftClients = leftClients;
      assert.deepEqual(leftClients, [], "no mosh-client is left running");
      assert.deepEqual(leftServers, [], "no mosh-server is left running");

      /** Waits until exactly `count` of our processes named `name` remain, unchanged for one second. */
      const stableOurs = async (name: string, before: Set<number>, count: number, label: string, timeoutMs = 20_000) => {
        let last = "";
        let since = 0;
        return poll(label, async () => {
          const found = (await ours(name, before)).sort((a, b) => a - b);
          if (found.join(",") !== last) {
            last = found.join(",");
            since = Date.now();
            return undefined;
          }
          return found.length === count && Date.now() - since >= 1_000 ? found : undefined;
        }, timeoutMs);
      };

      // 5. mosh-client dies on its own (crash / SIGKILL): the terminal ends and its detached
      // mosh-server is still stopped over SSH, without any closeShell call.
      const crashing = await open("mosh");
      const [crashServer] = await stableOurs("mosh-server", serversBefore, 1, "the crash test's mosh-server");
      const [crashClient] = await stableOurs("mosh-client", clientsBefore, 1, "the crash test's mosh-client");
      await service.writeShell({ id: crashing.id, data: "echo crash-ready-$((40+2))\n" });
      await waitFor("the crash test shell to answer", () => plain(crashing.output).includes("crash-ready-42"), 30_000);
      process.kill(crashClient!, "SIGKILL");
      await waitFor("the terminal to end after its client was killed", () => crashing.exit !== null, 15_000);
      await stableOurs("mosh-server", serversBefore, 0, "the orphan mosh-server to be stopped", 20_000);
      report.clientCrash = { server: crashServer, client: crashClient, exit: crashing.exit, serverStopped: true };

      // 6. Persistent mode: the Mosh shell runs inside a screen session that outlives its
      // mosh-server; closing the terminal ends that screen session too.
      const persistent = await open("mosh", true);
      report.persistentMultiplexer = persistent.multiplexer;
      assert.equal(persistent.multiplexer, "screen", "this Mac has /usr/bin/screen and no tmux");
      const [persistentServer] = await stableOurs("mosh-server", serversBefore, 1, "the persistent shell's mosh-server");
      await service.writeShell({ id: persistent.id, data: "export ORVLET_KEPT=persisted-$((60+3)); echo \"sty=$STY\"\n" });
      const sty = await waitFor("STY inside the Mosh shell", () => /sty=(\d+\.orvlet-[0-9a-f]{8})/u.exec(plain(persistent.output))?.[1], 30_000, () => JSON.stringify(plain(persistent.output).slice(-400)));
      const screenName = sty.replace(/^\d+\./u, "");
      // A `screen -ls` row (the typed command line also contains the name, so match the row format).
      const screenRow = new RegExp(`\\d+\\.${screenName}\\s+\\(`, "u");
      report.screenSession = screenName;
      const probe = await open("ssh");
      const remote = async (command: string, marker: string) => {
        probe.output = "";
        await service.writeShell({ id: probe.id, data: `${command}; echo "${marker}-$((40+2))"\n` });
        await waitFor(marker, () => plain(probe.output).includes(`${marker}-42`), 20_000, () => JSON.stringify(plain(probe.output).slice(-400)));
        return plain(probe.output);
      };
      // The mosh-server is lost (killed); the screen session and its shell state survive it.
      process.kill(persistentServer!, "SIGKILL");
      await stableOurs("mosh-server", serversBefore, 0, "the persistent shell's mosh-server to be gone");
      await sleep(1_000);
      const listed = await remote("screen -ls", "listed");
      report.screenListedAfterServerLoss = screenRow.test(listed);
      assert.ok(screenRow.test(listed), `screen -ls still lists ${screenName}: ${listed.slice(-400)}`);
      const keptFile = `${home}/orvlet-kept-${screenName}.txt`;
      // macOS screen 4.00.03 takes `-X stuff` text literally (no ^M or octal escapes), so the
      // carriage return comes from printf.
      const hardcopy = `${home}/orvlet-hardcopy-${screenName}.txt`;
      await remote(`screen -S ${screenName} -X stuff "$(printf '%s\\r' 'echo "$ORVLET_KEPT" > ${keptFile}')"; for i in 1 2 3 4 5 6 7 8 9 10; do [ -s ${keptFile} ] && break; sleep 0.5; done; cat ${keptFile}; screen -S ${screenName} -X hardcopy ${hardcopy}; sleep 0.5; grep -v "^[[:space:]]*$" ${hardcopy} | tail -n 8 | cat -v; rm -f ${hardcopy}`, "kept");
      assert.match(plain(probe.output), /^persisted-63\r?$/mu, "the shell inside screen kept its state after the mosh-server was lost");
      report.persistentStateKept = true;
      await service.closeShell({ id: persistent.id });
      await sleep(1_000);
      const afterClose = await remote(`rm -f ${keptFile}; screen -ls`, "closed");
      report.screenListedAfterClose = screenRow.test(afterClose);
      assert.equal(screenRow.test(afterClose), false, "closing the terminal ends its screen session");
      await service.closeShell({ id: probe.id });
      await stableOurs("mosh-client", clientsBefore, 0, "no mosh-client left");
      await service.disconnect({ sessionId: session.sessionId });
    });
  } finally {
    t.diagnostic(`row1255 ${JSON.stringify(report)}`);
    await service.dispose();
    for (const pid of await ours("mosh-server", serversBefore)) process.kill(pid, "SIGKILL");
    for (const pid of await ours("mosh-client", clientsBefore)) process.kill(pid, "SIGKILL");
    await sshd.stop();
  }
});
