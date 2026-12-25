// Run with: ORVLET_TEST_SSHD=1 pnpm exec tsx --test tests/remote-files-agent-forwarding.test.ts
// Opt-in SSH agent forwarding for Remote Files terminals (specs/remote-files.md): a scratch
// ssh-agent (its own socket; the user's agent is never used) holds the client key; a shell on the
// real unprivileged sshd sees that key with `ssh-add -l` only when forwarding is on.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { userInfo } from "node:os";
import { promisify } from "node:util";
import test from "node:test";
import { parseSshHostKeyError } from "../packages/shared/src/index.ts";
import { SshKnownHosts } from "../packages/shared/src/node.ts";
import { RemoteFilesService } from "../packages/server/src/remote/files/remoteFilesService.ts";
import { sshdAvailable, startTestSshd, withoutSshAgent } from "./support/unprivilegedSshd.ts";

const exec = promisify(execFile);
const enabled = process.env.ORVLET_TEST_SSHD === "1" && sshdAvailable && existsSync("/usr/bin/ssh-agent");

async function runInShell(service: RemoteFilesService, sessionId: string, command: string, marker: string): Promise<string> {
  const shell = await service.openShell({ sessionId, cols: 120, rows: 30, persistent: false, trackDirectory: false });
  let output = "";
  service.onDynamicShellData(shell.id)((data) => (output += data));
  await service.writeShell({ id: shell.id, data: `${command}; echo ${marker}-$?\n` });
  const started = Date.now();
  while (!new RegExp(`${marker}-\\d`, "u").test(output) && Date.now() - started < 15_000) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await service.closeShell({ id: shell.id });
  return output;
}

test("agent forwarding is opt-in and exposes the local agent's keys to the server shell", { skip: !enabled, timeout: 120_000 }, async () => {
  const sshd = await startTestSshd();
  const socket = join(sshd.dir, "agent.sock");
  const agent = spawn("/usr/bin/ssh-agent", ["-D", "-a", socket], { stdio: "ignore" });
  const service = new RemoteFilesService({
    storageDir: join(sshd.dir, "orvlet", "remote-files"),
    knownHosts: new SshKnownHosts({ orvletStorePath: join(sshd.dir, "orvlet", "known_hosts"), readOnlyFiles: [] }),
  });
  try {
    await withoutSshAgent(async () => {
      for (let attempt = 0; attempt < 50 && !existsSync(socket); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      await exec("/usr/bin/ssh-add", [sshd.clientKey], { env: { ...process.env, SSH_AUTH_SOCK: socket } });
      const { stdout: keyList } = await exec("/usr/bin/ssh-add", ["-l"], { env: { ...process.env, SSH_AUTH_SOCK: socket } });
      const keyFingerprint = keyList.split(/\s+/u)[1]!;
      process.env.SSH_AUTH_SOCK = socket;

      // Authenticates with the scratch agent (no key path).
      const plain = await service.saveEndpoint({ name: "No forwarding", kind: "sftp", host: "127.0.0.1", port: sshd.port, username: userInfo().username, initialPath: sshd.home });
      const refused = await service.connect({ endpointId: plain.id }).catch((error: Error) => parseSshHostKeyError(error.message));
      const confirmedHostKeys = [{ host: "127.0.0.1", port: sshd.port, fingerprint: (refused as { problem: { fingerprint: string } }).problem.fingerprint }];
      const first = await service.connect({ endpointId: plain.id, confirmedHostKeys });
      const without = await runInShell(service, first.sessionId, "ssh-add -l", "NOFWD");
      assert.doesNotMatch(without, new RegExp(keyFingerprint.replace(/[+/]/gu, "\\$&"), "u"), "without forwarding the server sees no agent");
      assert.match(without, /NOFWD-2/u, "ssh-add cannot reach an agent (exit 2)");
      await service.disconnect({ sessionId: first.sessionId });

      const forwarding = await service.saveEndpoint({ name: "Forwarding", kind: "sftp", host: "127.0.0.1", port: sshd.port, username: userInfo().username, initialPath: sshd.home, forwardAgent: true });
      const second = await service.connect({ endpointId: forwarding.id });
      const withAgent = await runInShell(service, second.sessionId, "ssh-add -l", "FWD");
      assert.ok(withAgent.includes(keyFingerprint), `the forwarded agent lists the key: ${withAgent.slice(-400)}`);
      assert.match(withAgent, /FWD-0/u);
      await service.disconnect({ sessionId: second.sessionId });

      // No agent: a clear error instead of a silent connection without forwarding.
      delete process.env.SSH_AUTH_SOCK;
      await assert.rejects(service.connect({ endpointId: forwarding.id }), /needs a running SSH agent/u);
    });
  } finally {
    await service.dispose();
    agent.kill("SIGTERM");
    await sshd.stop();
  }
});
