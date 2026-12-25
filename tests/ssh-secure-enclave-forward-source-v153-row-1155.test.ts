// Row 1155 forwarding acceptance: a scratch ssh-agent stands in for the Main-owned Secure Enclave
// socket. It proves Remote Files selects that per connection; it does not simulate Touch ID or SE.
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { userInfo } from "node:os";
import { promisify } from "node:util";
import test from "node:test";
import { remoteFilesEndpointSchema } from "../packages/shared/src/index.ts";
import { decodeProfileBundle, encodeProfileBundle } from "../packages/server/src/remote/files/profileBundle.ts";
import { RemoteFilesService } from "../packages/server/src/remote/files/remoteFilesService.ts";
import { SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV } from "../packages/desktop/src/main/sshSecureEnclave/controller.ts";
import { parseSshHostKeyError } from "../packages/shared/src/index.ts";
import { SshKnownHosts } from "../packages/shared/src/node.ts";
import { sshdAvailable, startTestSshd } from "./support/unprivilegedSshd.ts";

const exec = promisify(execFile);
const enabled = process.env.ORVLET_TEST_SSHD === "1" && sshdAvailable && existsSync("/usr/bin/ssh-agent");

async function waitFor(path: string): Promise<void> {
  for (let attempt = 0; attempt < 50 && !existsSync(path); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(existsSync(path), `SSH agent socket is ready: ${path}`);
}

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

function startAgent(path: string): ChildProcess {
  return spawn("/usr/bin/ssh-agent", ["-D", "-a", path], { stdio: "ignore" });
}

test("source defaults to the user agent; profile files never carry local forwarding choices", async () => {
  const endpoint = remoteFilesEndpointSchema.parse({
    id: "ssh_source_test",
    name: "Server",
    kind: "sftp",
    host: "server.example.com",
    username: "dev",
    forwardAgent: true,
    createdAt: 0,
  });
  assert.equal(endpoint.forwardAgentSource, undefined, "the absent setting keeps the existing user-agent default without materializing it");
  const selected = remoteFilesEndpointSchema.parse({ ...endpoint, forwardAgentSource: "secure-enclave" });
  assert.equal(selected.forwardAgentSource, "secure-enclave");
  const bundle = await encodeProfileBundle([selected]);
  const decoded = await decodeProfileBundle(bundle);
  assert.equal(decoded.endpoints[0]!.forwardAgent, undefined);
  assert.equal(decoded.endpoints[0]!.forwardAgentSource, undefined);
});

test("Remote Files forwards only the explicitly selected Secure Enclave socket to the final SSH server", { skip: !enabled, timeout: 120_000 }, async (t) => {
  const sshd = await startTestSshd();
  const userSocket = join(sshd.dir, "user-agent.sock");
  const secureSocket = join(sshd.dir, "secure-enclave-agent.sock");
  const userAgent = startAgent(userSocket);
  const secureAgent = startAgent(secureSocket);
  const service = new RemoteFilesService({
    storageDir: join(sshd.dir, "orvlet", "remote-files"),
    knownHosts: new SshKnownHosts({ orvletStorePath: join(sshd.dir, "orvlet", "known_hosts"), readOnlyFiles: [] }),
  });
  const oldUserAgent = process.env.SSH_AUTH_SOCK;
  const oldSecureAgent = process.env[SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV];
  t.after(async () => {
    await service.dispose();
    userAgent.kill("SIGTERM");
    secureAgent.kill("SIGTERM");
    await sshd.stop();
    if (oldUserAgent === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = oldUserAgent;
    if (oldSecureAgent === undefined) delete process.env[SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV];
    else process.env[SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV] = oldSecureAgent;
  });

  await Promise.all([waitFor(userSocket), waitFor(secureSocket)]);
  await exec("/usr/bin/ssh-add", [sshd.clientKey], { env: { ...process.env, SSH_AUTH_SOCK: secureSocket } });
  const { stdout: keyList } = await exec("/usr/bin/ssh-add", ["-l"], { env: { ...process.env, SSH_AUTH_SOCK: secureSocket } });
  const fingerprint = keyList.split(/\s+/u)[1]!;
  process.env.SSH_AUTH_SOCK = userSocket;
  process.env[SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV] = secureSocket;

  const save = async (forwardAgentSource: "user" | "secure-enclave") => service.saveEndpoint({
    name: forwardAgentSource,
    kind: "sftp",
    host: "127.0.0.1",
    port: sshd.port,
    username: userInfo().username,
    privateKeyPath: sshd.clientKey,
    forwardAgent: true,
    forwardAgentSource,
    initialPath: sshd.home,
  });
  const noAgent = await save("user");
  const hostKey = await service.connect({ endpointId: noAgent.id }).catch((error: Error) => parseSshHostKeyError(error.message));
  assert.ok(typeof hostKey === "object" && hostKey !== null && "problem" in hostKey);
  const confirmedHostKeys = [{ host: "127.0.0.1", port: sshd.port, fingerprint: hostKey.problem.fingerprint }];
  const noAgentResult = await service.connect({ endpointId: noAgent.id, confirmedHostKeys });
  const normalOutput = await runInShell(service, noAgentResult.sessionId, "ssh-add -l", "USERAGENT");
  assert.doesNotMatch(normalOutput, new RegExp(fingerprint.replace(/[+/]/gu, "\\$&"), "u"));
  await service.disconnect({ sessionId: noAgentResult.sessionId });

  const secure = await save("secure-enclave");
  const secureResult = await service.connect({ endpointId: secure.id });
  const secureOutput = await runInShell(service, secureResult.sessionId, "ssh-add -l", "SECUREAGENT");
  assert.ok(secureOutput.includes(fingerprint), `the selected socket's identity reaches the final server: ${secureOutput.slice(-400)}`);
  assert.match(secureOutput, /SECUREAGENT-0/u);
  await service.disconnect({ sessionId: secureResult.sessionId });
});
