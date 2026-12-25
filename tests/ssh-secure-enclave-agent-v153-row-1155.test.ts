// Row 1155 source acceptance: the SSH agent protocol over an isolated socket with a fake native
// bridge. This proves framing and SSH ECDSA encoding, not Secure Enclave hardware or Touch ID.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, sign as signData, verify as verifyData } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import {
  SSH_SECURE_ENCLAVE_AGENT_LIMITS,
  startSshSecureEnclaveAgent,
} from "../packages/desktop/src/main/sshSecureEnclave/agent.ts";
import type {
  SecureEnclaveIdentity,
  SecureEnclaveNativeHelper,
} from "../packages/desktop/src/main/sshSecureEnclave/nativeHelper.ts";

function sshString(value: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(value.length);
  return Buffer.concat([length, value]);
}

function text(value: string): Buffer {
  return sshString(Buffer.from(value, "utf8"));
}

function agentFrame(type: number, body = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(5);
  header.writeUInt32BE(body.length + 1);
  header[4] = type;
  return Buffer.concat([header, body]);
}

function readString(input: Buffer, offset = 0): { value: Buffer; next: number } {
  const length = input.readUInt32BE(offset);
  const start = offset + 4;
  return { value: input.subarray(start, start + length), next: start + length };
}

function key(id: string, fill: number): SecureEnclaveIdentity {
  const point = Buffer.alloc(65, fill);
  point[0] = 4;
  return { id: `app.orvlet.ssh.secureenclave.${id}`, comment: `orvlet-secure-enclave:${id}`, publicKey: point };
}

function encodeDerInteger(input: Buffer): Buffer {
  let value = input;
  while (value.length > 1 && value[0] === 0 && (value[1]! & 0x80) === 0) value = value.subarray(1);
  if ((value[0]! & 0x80) !== 0) value = Buffer.concat([Buffer.from([0]), value]);
  return Buffer.concat([Buffer.from([2, value.length]), value]);
}

function encodeDerSignature(r: Buffer, s: Buffer): Buffer {
  const body = Buffer.concat([encodeDerInteger(r), encodeDerInteger(s)]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

async function request(socketPath: string, message: Buffer): Promise<Buffer> {
  const socket = createConnection(socketPath);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  return new Promise((resolve, reject) => {
    let received = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      if (received.length >= 4 && received.length >= received.readUInt32BE(0) + 4) {
        socket.end();
        resolve(received.subarray(0, received.readUInt32BE(0) + 4));
      }
    });
    socket.once("error", reject);
    socket.write(message);
  });
}

function fakeHelper(): SecureEnclaveNativeHelper & { signed: Array<{ id: string; data: Buffer }> } {
  const identities = [key("one-0000-0000-0000-000000000001", 0x11)];
  const signed: Array<{ id: string; data: Buffer }> = [];
  return {
    signed,
    async list() { return identities.slice(); },
    async generate() {
      const identity = key("two-0000-0000-0000-000000000002", 0x22);
      identities.push(identity);
      return identity;
    },
    async sign(id, data) {
      signed.push({ id, data: Buffer.from(data) });
      // DER ECDSA where r needs the SSH positive-mpint sign-protection byte.
      return Buffer.from([0x30, 0x08, 0x02, 0x02, 0x00, 0x80, 0x02, 0x02, 0x00, 0x01]);
    },
    async close() {},
  };
}

const haveOpenSsh = ["/usr/bin/ssh-add", "/usr/bin/ssh-keygen"].every(existsSync);

function runOpenSsh(command: string, args: string[], options: { env: NodeJS.ProcessEnv; input?: Buffer }): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env: options.env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
    child.stdin.end(options.input ?? "");
  });
}

test("Secure Enclave agent advertises only helper identities and returns an OpenSSH ECDSA signature", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-se-agent-v153-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const helper = fakeHelper();
  const socketPath = join(home, "run", "agent.sock");
  const agent = await startSshSecureEnclaveAgent({ socketPath, helper });
  t.after(() => agent.close());

  assert.deepEqual(SSH_SECURE_ENCLAVE_AGENT_LIMITS, { maxMessageBytes: 262_144, maxPendingPerConnection: 16 });
  const socketInfo = await stat(socketPath);
  assert.equal(socketInfo.mode & 0o777, 0o600);
  assert.equal((await stat(join(home, "run"))).mode & 0o777, 0o700);

  const identitiesAnswer = await request(socketPath, agentFrame(11));
  assert.equal(identitiesAnswer[4], 12);
  assert.equal(identitiesAnswer.readUInt32BE(5), 1);
  const blob = readString(identitiesAnswer, 9).value;
  const algorithm = readString(blob);
  const curve = readString(blob, algorithm.next);
  const publicPoint = readString(blob, curve.next);
  assert.equal(algorithm.value.toString(), "ecdsa-sha2-nistp256");
  assert.equal(curve.value.toString(), "nistp256");
  assert.equal(publicPoint.value[0], 4);
  assert.match((await agent.listKeys())[0]!.publicKey, /^ecdsa-sha2-nistp256 /u);

  const signingData = Buffer.from("orvlet row 1155 SSH proof");
  const signBody = Buffer.concat([sshString(blob), sshString(signingData), Buffer.alloc(4)]);
  const signatureAnswer = await request(socketPath, agentFrame(13, signBody));
  assert.equal(signatureAnswer[4], 14);
  assert.equal(helper.signed.length, 1);
  assert.deepEqual(helper.signed[0]!.data, signingData);
  assert.equal(helper.signed[0]!.id, "app.orvlet.ssh.secureenclave.one-0000-0000-0000-000000000001");

  const signature = readString(signatureAnswer, 5).value;
  const signatureAlgorithm = readString(signature);
  const signaturePair = readString(signature, signatureAlgorithm.next);
  assert.equal(signatureAlgorithm.value.toString(), "ecdsa-sha2-nistp256");
  const r = readString(signaturePair.value);
  const s = readString(signaturePair.value, r.next);
  assert.deepEqual(r.value, Buffer.from([0, 0x80]));
  assert.deepEqual(s.value, Buffer.from([1]));
  assert.equal(s.next, signaturePair.value.length);
});

test("Secure Enclave agent fails unknown identities and unsupported agent operations closed", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-se-agent-fail-v153-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agent = await startSshSecureEnclaveAgent({ socketPath: join(home, "agent.sock"), helper: fakeHelper() });
  t.after(() => agent.close());

  const unknownBlob = Buffer.concat([text("ecdsa-sha2-nistp256"), text("nistp256"), sshString(key("other-0000-0000-0000-000000000003", 0x33).publicKey)]);
  const unknownRequest = agentFrame(13, Buffer.concat([sshString(unknownBlob), sshString(Buffer.from("data")), Buffer.alloc(4)]));
  assert.equal((await request(agent.socketPath, unknownRequest))[4], 5);
  assert.equal((await request(agent.socketPath, agentFrame(17)))[4], 5, "key management remains unavailable over the agent protocol");
});

test("agent ECDSA wire signature verifies against its advertised public key", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-se-agent-crypto-v153-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = pair.publicKey.export({ format: "jwk" });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
  const identity: SecureEnclaveIdentity = {
    id: "app.orvlet.ssh.secureenclave.crypto-0000-0000-000000000004",
    comment: "orvlet-secure-enclave:crypto-fixture",
    publicKey: point,
  };
  const helper = fakeHelper();
  helper.list = async () => [identity];
  helper.sign = async (_id, data) => signData("sha256", data, pair.privateKey);
  const agent = await startSshSecureEnclaveAgent({ socketPath: join(home, "agent.sock"), helper });
  t.after(() => agent.close());

  const blob = Buffer.concat([text("ecdsa-sha2-nistp256"), text("nistp256"), sshString(point)]);
  const message = Buffer.from("verify a Secure Enclave agent signature");
  const response = await request(
    agent.socketPath,
    agentFrame(13, Buffer.concat([sshString(blob), sshString(message), Buffer.alloc(4)])),
  );
  assert.equal(response[4], 14);
  const signature = readString(response, 5).value;
  const algorithm = readString(signature);
  const pairBlob = readString(signature, algorithm.next).value;
  const r = readString(pairBlob);
  const s = readString(pairBlob, r.next);
  assert.equal(verifyData("sha256", message, pair.publicKey, encodeDerSignature(r.value, s.value)), true);
});

test("OpenSSH lists and verifies signatures from the Secure Enclave agent protocol", { skip: !haveOpenSsh }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-se-agent-openssh-v153-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = pair.publicKey.export({ format: "jwk" });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
  const identity: SecureEnclaveIdentity = {
    id: "app.orvlet.ssh.secureenclave.openssh-0000-0000-000000000005",
    comment: "row 1155 secure enclave fixture",
    publicKey: point,
  };
  const helper = fakeHelper();
  helper.list = async () => [identity];
  helper.sign = async (_id, data) => signData("sha256", data, pair.privateKey);
  const agent = await startSshSecureEnclaveAgent({ socketPath: join(home, "agent.sock"), helper });
  t.after(() => agent.close());
  const env = { ...process.env, HOME: home, TMPDIR: home, SSH_AUTH_SOCK: agent.socketPath };

  const listed = await runOpenSsh("/usr/bin/ssh-add", ["-l"], { env });
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /row 1155 secure enclave fixture/u);
  const publicKeyPath = join(home, "secure-enclave.pub");
  const messagePath = join(home, "message.txt");
  await writeFile(publicKeyPath, `${(await agent.listKeys())[0]!.publicKey}\n`);
  await writeFile(messagePath, "verify the Secure Enclave SSH agent signature\n");

  const signed = await runOpenSsh("/usr/bin/ssh-keygen", ["-Y", "sign", "-f", publicKeyPath, "-n", "file", messagePath], { env });
  assert.equal(signed.status, 0, signed.stderr);
  const checked = await runOpenSsh("/usr/bin/ssh-keygen", ["-Y", "check-novalidate", "-n", "file", "-s", `${messagePath}.sig`], {
    env,
    input: await readFile(messagePath),
  });
  assert.equal(checked.status, 0, checked.stderr);
});

test("a disconnected SSH client cancels its in-flight signing helper", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-se-agent-cancel-v153-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const helper = fakeHelper();
  let signalSeen: AbortSignal | undefined;
  let started!: () => void;
  let canceled!: () => void;
  const signing = new Promise<void>((resolve) => { started = resolve; });
  const cancellation = new Promise<void>((resolve) => { canceled = resolve; });
  helper.sign = async (_id, _data, signal) => {
    signalSeen = signal;
    started();
    await new Promise<void>((resolve) => signal?.addEventListener("abort", () => { canceled(); resolve(); }, { once: true }));
    throw new Error("signing canceled");
  };
  const agent = await startSshSecureEnclaveAgent({ socketPath: join(home, "agent.sock"), helper });
  t.after(() => agent.close());

  const identity = key("one-0000-0000-0000-000000000001", 0x11);
  const blob = Buffer.concat([text("ecdsa-sha2-nistp256"), text("nistp256"), sshString(identity.publicKey)]);
  const sign = agentFrame(13, Buffer.concat([sshString(blob), sshString(Buffer.from("data")), Buffer.alloc(4)]));
  const socket = createConnection(agent.socketPath);
  await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  const closed = new Promise<void>((resolve) => socket.once("close", resolve));
  socket.write(sign);
  await signing;
  socket.destroy();
  await closed;
  await cancellation;
  assert.equal(signalSeen?.aborted, true);
  await agent.close();
});

test("agent bounds queued requests and removes only its own socket at shutdown", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-se-agent-cap-v153-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const identity = key("one-0000-0000-0000-000000000001", 0x11);
  const helper = fakeHelper();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const originalSign = helper.sign;
  helper.sign = async (id, data) => { await blocked; return originalSign(id, data); };
  const agent = await startSshSecureEnclaveAgent({ socketPath: join(home, "agent.sock"), helper });
  const socket = createConnection(agent.socketPath);
  t.after(() => socket.destroy());
  await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  const blob = Buffer.concat([text("ecdsa-sha2-nistp256"), text("nistp256"), sshString(identity.publicKey)]);
  const sign = agentFrame(13, Buffer.concat([sshString(blob), sshString(Buffer.from("data")), Buffer.alloc(4)]));
  const closed = new Promise<number>((resolve) => {
    let bytes = 0;
    socket.on("data", (chunk: Buffer) => { bytes += chunk.length; });
    socket.once("close", () => resolve(bytes));
  });
  socket.write(Buffer.concat(Array.from({ length: SSH_SECURE_ENCLAVE_AGENT_LIMITS.maxPendingPerConnection + 1 }, () => sign)));
  assert.equal(await closed, 0, "17 pipelined requests close without forwarding a signing request");
  assert.equal(helper.signed.length, 0);
  release();
  await agent.close();
  assert.equal(await stat(agent.socketPath).catch(() => null), null);
});
