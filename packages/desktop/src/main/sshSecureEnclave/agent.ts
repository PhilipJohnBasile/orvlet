// A narrow OpenSSH agent for Orvlet's Secure Enclave identities. It never handles private key bytes.
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, rm, stat } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname, resolve } from "node:path";
import type { SecureEnclaveIdentity, SecureEnclaveNativeHelper } from "./nativeHelper.js";

const MAX_MESSAGE_BYTES = 256 * 1024;
const MAX_PENDING_PER_CONNECTION = 16;
const FAILURE = 5;
const REQUEST_IDENTITIES = 11;
const IDENTITIES_ANSWER = 12;
const SIGN_REQUEST = 13;
const SIGN_RESPONSE = 14;
const ECDSA_ALGORITHM = "ecdsa-sha2-nistp256";
const ECDSA_CURVE = "nistp256";

export interface SshSecureEnclaveKey {
  id: string;
  comment: string;
  fingerprint: string;
  publicKey: string;
}

export interface SshSecureEnclaveAgent {
  readonly socketPath: string;
  listKeys(): Promise<SshSecureEnclaveKey[]>;
  generateKey(): Promise<SshSecureEnclaveKey>;
  close(): Promise<void>;
}

function sshString(value: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(value.length);
  return Buffer.concat([length, value]);
}

function sshText(value: string): Buffer {
  return sshString(Buffer.from(value, "utf8"));
}

function frame(type: number, body: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt32BE(body.length + 1, 0);
  head[4] = type;
  return Buffer.concat([head, body]);
}

function readSshString(input: Buffer, offset: number): { value: Buffer; next: number } | null {
  if (offset + 4 > input.length) return null;
  const length = input.readUInt32BE(offset);
  if (length > MAX_MESSAGE_BYTES || offset + 4 + length > input.length) return null;
  return { value: input.subarray(offset + 4, offset + 4 + length), next: offset + 4 + length };
}

function identityBlob(identity: SecureEnclaveIdentity): Buffer {
  return Buffer.concat([sshText(ECDSA_ALGORITHM), sshText(ECDSA_CURVE), sshString(identity.publicKey)]);
}

function fingerprint(blob: Buffer): string {
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/u, "")}`;
}

function positiveMpint(input: Buffer): Buffer {
  let start = 0;
  while (start < input.length - 1 && input[start] === 0) start += 1;
  let value = input.subarray(start);
  if (value.length === 0) value = Buffer.from([0]);
  else if ((value[0]! & 0x80) !== 0) value = Buffer.concat([Buffer.from([0]), value]);
  return value;
}

function readDerSignature(input: Buffer): { r: Buffer; s: Buffer } | null {
  if (input.length < 8 || input.length > 80 || input[0] !== 0x30) return null;
  let offset = 1;
  const sequenceLength = input[offset++]!;
  if ((sequenceLength & 0x80) !== 0 || sequenceLength !== input.length - 2) return null;
  if (input[offset++] !== 0x02) return null;
  const rLength = input[offset++]!;
  if (rLength === 0 || offset + rLength + 2 > input.length) return null;
  const r = positiveMpint(input.subarray(offset, offset + rLength));
  offset += rLength;
  if (input[offset++] !== 0x02) return null;
  const sLength = input[offset++]!;
  if (sLength === 0 || offset + sLength !== input.length) return null;
  const s = positiveMpint(input.subarray(offset, offset + sLength));
  return { r, s };
}

function parseSignRequest(body: Buffer): { key: Buffer; data: Buffer; flags: number } | null {
  const key = readSshString(body, 0);
  if (!key) return null;
  const data = readSshString(body, key.next);
  if (!data || data.next + 4 !== body.length) return null;
  return { key: key.value, data: data.value, flags: body.readUInt32BE(data.next) };
}

async function prepareSocketPath(socketPath: string): Promise<void> {
  const directory = dirname(socketPath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const info = await stat(directory);
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error("The Secure Enclave agent folder is owned by another user.");
  const existing = await lstat(socketPath).catch(() => null);
  if (!existing) return;
  if (!existing.isSocket()) throw new Error("The Secure Enclave agent path exists and is not a socket; it was left alone.");
  if (typeof process.getuid === "function" && existing.uid !== process.getuid()) throw new Error("The Secure Enclave agent socket is owned by another user; it was left alone.");
  const active = await new Promise<boolean>((done) => {
    const probe = createConnection(socketPath);
    probe.once("connect", () => { probe.destroy(); done(true); });
    probe.once("error", () => done(false));
  });
  if (active) throw new Error("Another Secure Enclave SSH agent answers on that socket.");
  await rm(socketPath, { force: true });
}

async function claimSocket(server: Server, socketPath: string): Promise<{ dev: number; ino: number }> {
  await prepareSocketPath(socketPath);
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const onError = (error: Error) => { server.off("listening", onListening); rejectPromise(error); };
    const onListening = () => { server.off("error", onError); resolvePromise(); };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(socketPath);
  });
  await chmod(socketPath, 0o600);
  const info = await lstat(socketPath);
  if (!info.isSocket() || (typeof process.getuid === "function" && info.uid !== process.getuid())) {
    throw new Error("The Secure Enclave agent socket could not be secured.");
  }
  return { dev: info.dev, ino: info.ino };
}

function asKey(identity: SecureEnclaveIdentity): SshSecureEnclaveKey {
  const blob = identityBlob(identity);
  return {
    id: identity.id,
    comment: identity.comment,
    fingerprint: fingerprint(blob),
    publicKey: `${ECDSA_ALGORITHM} ${blob.toString("base64")} ${identity.comment}`,
  };
}

export async function startSshSecureEnclaveAgent(options: {
  socketPath: string;
  helper: SecureEnclaveNativeHelper;
}): Promise<SshSecureEnclaveAgent> {
  const socketPath = resolve(options.socketPath);
  const clients = new Set<Socket>();
  let closed = false;

  const answerRequest = async (request: Buffer, signal: AbortSignal): Promise<Buffer> => {
    if (signal.aborted) return frame(FAILURE);
    const type = request[4];
    const body = request.subarray(5);
    if (type === REQUEST_IDENTITIES && body.length === 0) {
      const identities = await options.helper.list();
      if (identities.length > 256) return frame(FAILURE);
      const entries = identities.map((identity) => {
        const blob = identityBlob(identity);
        return Buffer.concat([sshString(blob), sshText(identity.comment.slice(0, 200))]);
      });
      return frame(IDENTITIES_ANSWER, Buffer.concat([Buffer.from([0, 0, 0, entries.length]), ...entries]));
    }
    if (type === SIGN_REQUEST) {
      const parsed = parseSignRequest(body);
      if (!parsed || parsed.flags !== 0 || parsed.data.length > MAX_MESSAGE_BYTES) return frame(FAILURE);
      const identities = await options.helper.list();
      const identity = identities.find((item) => identityBlob(item).equals(parsed.key));
      if (!identity) return frame(FAILURE);
      const der = await options.helper.sign(identity.id, parsed.data, signal);
      const signature = readDerSignature(der);
      if (!signature) return frame(FAILURE);
      const ecdsaPair = Buffer.concat([sshString(signature.r), sshString(signature.s)]);
      const signatureBlob = Buffer.concat([sshText(ECDSA_ALGORITHM), sshString(ecdsaPair)]);
      return frame(SIGN_RESPONSE, sshString(signatureBlob));
    }
    return frame(FAILURE);
  };

  const server = createServer((socket) => {
    clients.add(socket);
    const cancellation = new AbortController();
    socket.once("close", () => {
      cancellation.abort();
      clients.delete(socket);
    });
    let input = Buffer.alloc(0);
    let pending = 0;
    let queue = Promise.resolve();
    socket.on("data", (chunk: Buffer) => {
      input = Buffer.concat([input, chunk]);
      if (input.length > MAX_MESSAGE_BYTES + 4) { socket.destroy(); return; }
      while (input.length >= 4) {
        const length = input.readUInt32BE(0);
        if (length < 1 || length > MAX_MESSAGE_BYTES) { socket.destroy(); return; }
        if (input.length < 4 + length) return;
        if (pending >= MAX_PENDING_PER_CONNECTION) { socket.destroy(); return; }
        const request = Buffer.from(input.subarray(0, 4 + length));
        input = input.subarray(4 + length);
        pending += 1;
        queue = queue.then(async () => {
          const response = await answerRequest(request, cancellation.signal).catch(() => frame(FAILURE));
          pending -= 1;
          if (!socket.destroyed) socket.write(response);
        });
      }
    });
  });

  const inode = await claimSocket(server, socketPath);
  const removeOwnedSocket = async () => {
    const current = await lstat(socketPath).catch(() => null);
    if (current?.isSocket() && current.dev === inode.dev && current.ino === inode.ino) await rm(socketPath, { force: true });
  };
  return {
    socketPath,
    async listKeys() { return (await options.helper.list()).map(asKey); },
    async generateKey() { return asKey(await options.helper.generate()); },
    async close() {
      if (closed) return;
      closed = true;
      for (const client of clients) client.destroy();
      await new Promise<void>((done) => server.close(() => done()));
      await removeOwnedSocket();
    },
  };
}

export const SSH_SECURE_ENCLAVE_AGENT_LIMITS = {
  maxMessageBytes: MAX_MESSAGE_BYTES,
  maxPendingPerConnection: MAX_PENDING_PER_CONNECTION,
} as const;
