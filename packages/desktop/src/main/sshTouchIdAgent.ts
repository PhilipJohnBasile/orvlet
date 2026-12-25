// Touch ID for SSH keys (specs/touch-id-ssh-auth.md): a gating SSH agent in front of the user's own
// agent. It never holds a private key: identities are forwarded, every signature needs the gate
// (Touch ID in production), and key management requests are refused.
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, realpath, rm, stat } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname, resolve } from "node:path";
import type { SshTouchIdOutcome } from "@orvlet/shared";

export const SSH_AGENT_MAX_MESSAGE_BYTES = 256 * 1024;
export const SSH_AGENT_GATE_TIMEOUT_MS = 60_000;
/** Sign requests waiting for Touch ID; more are refused at once (specs/touch-id-ssh-auth.md). */
export const SSH_AGENT_MAX_WAITING = 8;
/** Requests one connection may have received and not yet answered; more closes the connection. */
export const SSH_AGENT_MAX_PENDING_PER_CONNECTION = 16;
const FAILURE = 5;
const REQUEST_IDENTITIES = 11;
const IDENTITIES_ANSWER = 12;
const SIGN_REQUEST = 13;
const EXTENSION = 27;
const FORWARDED_EXTENSIONS = new Set(["session-bind@openssh.com"]);

export interface SshSignApproval {
  /** `SHA256:<base64>` like `ssh-add -l`. */
  fingerprint: string;
  /** The key's comment from the upstream agent, when known. */
  comment?: string;
}

/**
 * True when the person approved (Touch ID); `false` or `"declined"` when they did not;
 * `"unavailable"` when Touch ID could not prompt (no sensor, locked out). Anything but `true` refuses.
 */
export type SshApprovalResult = boolean | "declined" | "unavailable";

export interface SshTouchIdAgentOptions {
  socketPath: string;
  upstreamPath: string;
  approve(request: SshSignApproval): Promise<SshApprovalResult>;
  /**
   * Whether a signature with this key needs approval (specs/touch-id-ssh-auth.md, "Which keys").
   * Absent: every key does. A key that does not is an ordinary key and is forwarded without a prompt.
   */
  requiresApproval?: (fingerprint: string) => boolean;
  /** Each signature request's outcome, with the key's fingerprint (never key material). */
  onOutcome?: (fingerprint: string, outcome: SshTouchIdOutcome) => void;
  gateTimeoutMs?: number;
  log?: (message: string) => void;
}

export interface SshTouchIdAgent {
  readonly socketPath: string;
  close(): Promise<void>;
}

function frame(type: number, body: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(5);
  header.writeUInt32BE(body.length + 1, 0);
  header[4] = type;
  return Buffer.concat([header, body]);
}

function readString(buffer: Buffer, offset: number): { value: Buffer; next: number } | null {
  if (offset + 4 > buffer.length) return null;
  const length = buffer.readUInt32BE(offset);
  if (offset + 4 + length > buffer.length) return null;
  return { value: buffer.subarray(offset + 4, offset + 4 + length), next: offset + 4 + length };
}

export function sshKeyFingerprint(blob: Buffer): string {
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/u, "")}`;
}

/** Key blob → comment, from an IDENTITIES_ANSWER body. */
export function parseIdentities(body: Buffer): Map<string, string> {
  const comments = new Map<string, string>();
  if (body.length < 4) return comments;
  let offset = 4;
  const count = body.readUInt32BE(0);
  for (let index = 0; index < count && index < 1_000; index += 1) {
    const blob = readString(body, offset);
    if (!blob) break;
    const comment = readString(body, blob.next);
    if (!comment) break;
    comments.set(blob.value.toString("base64"), comment.value.toString("utf8").slice(0, 200));
    offset = comment.next;
  }
  return comments;
}

/** A public identity of an agent: what `ssh-add -l` shows, never key material. */
export interface SshAgentIdentity {
  fingerprint: string;
  type: string;
  comment: string;
}

/**
 * Asks an agent for its identities with `REQUEST_IDENTITIES` (signs nothing, shows no prompt). Used
 * to list the upstream agent's keys in Settings (specs/touch-id-ssh-auth.md, "Which keys").
 */
export function listSshAgentIdentities(agentPath: string, timeoutMs = 5_000): Promise<SshAgentIdentity[]> {
  return new Promise((resolveList, reject) => {
    const socket = createConnection(agentPath);
    let buffered = Buffer.alloc(0);
    let settled = false;
    const finish = (error: Error | null, identities?: SshAgentIdentity[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolveList(identities ?? []);
    };
    const timer = setTimeout(() => finish(new Error("The SSH agent did not answer.")), timeoutMs);
    timer.unref?.();
    socket.once("connect", () => socket.write(frame(REQUEST_IDENTITIES)));
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length < 4) return;
      const length = buffered.readUInt32BE(0);
      if (length === 0 || length > SSH_AGENT_MAX_MESSAGE_BYTES) return finish(new Error("The SSH agent's answer is invalid."));
      if (buffered.length < 4 + length) return;
      if (buffered[4] !== IDENTITIES_ANSWER) return finish(new Error("The SSH agent refused to list its keys."));
      const body = buffered.subarray(5, 4 + length);
      const identities: SshAgentIdentity[] = [];
      for (const [blob, comment] of parseIdentities(body)) {
        const bytes = Buffer.from(blob, "base64");
        const type = readString(bytes, 0)?.value.toString("utf8") ?? "unknown";
        identities.push({ fingerprint: sshKeyFingerprint(bytes), type: type.slice(0, 64), comment });
      }
      finish(null, identities);
    });
    socket.once("error", (error) => finish(error));
    socket.once("close", () => finish(new Error("The SSH agent closed the connection.")));
  });
}

/**
 * The upstream agent, one connection per client connection (specs/touch-id-ssh-auth.md): OpenSSH's
 * session-bind applies to the connection it was sent on, so the later signature must use the same
 * one. Requests are sent one at a time; answers come back in order.
 */
class UpstreamConnection {
  private socket: Socket | null = null;
  private buffered = Buffer.alloc(0);
  private waiting: { resolve(answer: Buffer): void; reject(error: Error): void } | null = null;
  private failed: Error | null = null;

  constructor(private readonly path: string) {}

  private connect(): Socket {
    if (this.socket) return this.socket;
    const socket = createConnection(this.path);
    socket.on("data", (chunk: Buffer) => {
      this.buffered = Buffer.concat([this.buffered, chunk]);
      if (this.buffered.length < 4) return;
      const length = this.buffered.readUInt32BE(0);
      if (length > SSH_AGENT_MAX_MESSAGE_BYTES) return this.fail(new Error("The SSH agent's answer is too large."));
      if (this.buffered.length < 4 + length) return;
      const answer = this.buffered.subarray(0, 4 + length);
      this.buffered = this.buffered.subarray(4 + length);
      const waiting = this.waiting;
      this.waiting = null;
      waiting?.resolve(Buffer.from(answer));
    });
    socket.on("error", (error) => this.fail(error));
    socket.on("close", () => this.fail(new Error("The SSH agent closed the connection.")));
    this.socket = socket;
    return socket;
  }

  private fail(error: Error): void {
    this.failed ??= error;
    const waiting = this.waiting;
    this.waiting = null;
    waiting?.reject(error);
    this.socket?.destroy();
  }

  request(message: Buffer): Promise<Buffer> {
    if (this.failed) return Promise.reject(this.failed);
    const socket = this.connect();
    return new Promise((resolveAnswer, reject) => {
      const timer = setTimeout(() => this.fail(new Error("The SSH agent did not answer.")), 30_000);
      this.waiting = {
        resolve: (answer) => {
          clearTimeout(timer);
          resolveAnswer(answer);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      socket.write(message);
    });
  }

  close(): void {
    this.socket?.end();
    this.socket = null;
  }
}

async function claimSocketPath(socketPath: string): Promise<void> {
  const folder = dirname(socketPath);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await chmod(folder, 0o700);
  const folderInfo = await stat(folder);
  if (typeof process.getuid === "function" && folderInfo.uid !== process.getuid()) {
    throw new Error(`${folder} does not belong to this user.`);
  }
  const existing = await lstat(socketPath).catch(() => null);
  if (!existing) return;
  if (!existing.isSocket()) throw new Error(`${socketPath} exists and is not a socket; it was left alone.`);
  const alive = await new Promise<boolean>((done) => {
    const probe = createConnection(socketPath);
    probe.once("connect", () => {
      probe.destroy();
      done(true);
    });
    probe.once("error", () => done(false));
  });
  if (alive) throw new Error("Another gating agent answers on that socket.");
  await rm(socketPath, { force: true });
}

export async function startSshTouchIdAgent(options: SshTouchIdAgentOptions): Promise<SshTouchIdAgent> {
  const log = options.log ?? (() => {});
  const socketPath = resolve(options.socketPath);
  const upstream = await realpath(options.upstreamPath).catch(() => resolve(options.upstreamPath));
  const self = await realpath(dirname(socketPath)).then((folder) => resolve(folder, socketPath.split("/").at(-1)!)).catch(() => socketPath);
  if (upstream === socketPath || upstream === self) throw new Error("The upstream SSH agent is the gating agent itself.");
  await claimSocketPath(socketPath);
  const comments = new Map<string, string>();
  let gate: Promise<unknown> = Promise.resolve();
  let activePrompt: Promise<SshTouchIdOutcome> | null = null;
  let waitingSigns = 0;

  const approveInTurn = (request: SshSignApproval, signal: AbortSignal): Promise<SshTouchIdOutcome> => {
    if (signal.aborted) return Promise.resolve("cancelled");
    if (waitingSigns >= SSH_AGENT_MAX_WAITING) return Promise.resolve("declined");
    waitingSigns += 1;
    const turn = gate.then(async (): Promise<SshTouchIdOutcome> => {
      if (signal.aborted) return "cancelled";
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const timeout = new Promise<SshTouchIdOutcome>((done) => {
        timer = setTimeout(() => done("timed out"), options.gateTimeoutMs ?? SSH_AGENT_GATE_TIMEOUT_MS);
        timer.unref?.();
      });
      const cancelled = new Promise<SshTouchIdOutcome>((done) => {
        if (signal.aborted) {
          done("cancelled");
          return;
        }
        onAbort = () => done("cancelled");
        signal.addEventListener("abort", onAbort, { once: true });
      });
      try {
        // A prior prompt can outlive its own timeout or client connection. Wait for it to settle
        // before showing another system prompt, while keeping this request's deadline and cancel path.
        const previousPrompt = activePrompt;
        if (previousPrompt) {
          const promptSlot = await Promise.race([
            previousPrompt.then((): "free" => "free"),
            timeout,
            cancelled,
          ]);
          if (promptSlot !== "free") return promptSlot;
          if (signal.aborted) return "cancelled";
        }

        const approval = Promise.resolve()
          .then(() => options.approve(request))
          .then((result): SshTouchIdOutcome => (result === true ? "approved" : result === "unavailable" ? "unavailable" : "declined"))
          .catch((): SshTouchIdOutcome => "declined");
        activePrompt = approval;
        void approval.finally(() => {
          if (activePrompt === approval) activePrompt = null;
        });
        return await Promise.race([approval, timeout, cancelled]);
      } finally {
        if (timer) clearTimeout(timer);
        if (onAbort) signal.removeEventListener("abort", onAbort);
      }
    });
    gate = turn.catch(() => "declined");
    return turn.finally(() => {
      waitingSigns -= 1;
    });
  };

  const handle = async (
    message: Buffer,
    upstreamConnection: UpstreamConnection,
    signal: AbortSignal,
  ): Promise<Buffer> => {
    const type = message[4];
    const body = message.subarray(5);
    if (type === REQUEST_IDENTITIES) {
      const answer = await upstreamConnection.request(message);
      if (answer[4] === IDENTITIES_ANSWER) for (const [blob, comment] of parseIdentities(answer.subarray(5))) comments.set(blob, comment);
      return answer;
    }
    if (type === SIGN_REQUEST) {
      const blob = readString(body, 0);
      if (!blob) return frame(FAILURE);
      const fingerprint = sshKeyFingerprint(blob.value);
      const report = (outcome: SshTouchIdOutcome) => {
        log(`[ssh-touch-id] ${fingerprint} ${outcome}`);
        options.onOutcome?.(fingerprint, outcome);
      };
      // An ordinary key is signed as the upstream agent would sign it for any program of the user.
      if (options.requiresApproval && !options.requiresApproval(fingerprint)) {
        report("ordinary key");
        return signal.aborted ? frame(FAILURE) : await upstreamConnection.request(message);
      }
      const comment = comments.get(blob.value.toString("base64"));
      const outcome = await approveInTurn({ fingerprint, ...(comment ? { comment } : {}) }, signal);
      report(outcome);
      return outcome === "approved" && !signal.aborted ? await upstreamConnection.request(message) : frame(FAILURE);
    }
    if (type === EXTENSION) {
      const name = readString(body, 0)?.value.toString("utf8");
      return name && FORWARDED_EXTENSIONS.has(name) ? await upstreamConnection.request(message) : frame(FAILURE);
    }
    // Keys are managed on the upstream agent with ssh-add, never through the gate.
    return frame(FAILURE);
  };

  const connections = new Set<Socket>();
  const connectionCancellations = new Map<Socket, AbortController>();
  const serve = (socket: Socket): void => {
    connections.add(socket);
    const cancellation = new AbortController();
    connectionCancellations.set(socket, cancellation);
    const upstreamConnection = new UpstreamConnection(upstream);
    socket.once("close", () => {
      cancellation.abort();
      connectionCancellations.delete(socket);
      connections.delete(socket);
      upstreamConnection.close();
    });
    let buffered = Buffer.alloc(0);
    let queue: Promise<void> = Promise.resolve();
    let pending = 0;
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 4) {
        const length = buffered.readUInt32BE(0);
        if (length === 0 || length > SSH_AGENT_MAX_MESSAGE_BYTES) {
          socket.destroy();
          return;
        }
        if (buffered.length < 4 + length) return;
        const message = buffered.subarray(0, 4 + length);
        buffered = buffered.subarray(4 + length);
        if (pending >= SSH_AGENT_MAX_PENDING_PER_CONNECTION) {
          // A client that pipelines without waiting for answers cannot queue unbounded work.
          buffered = Buffer.alloc(0);
          socket.destroy();
          return;
        }
        pending += 1;
        // Answers go back in request order on each connection.
        queue = queue.then(async () => {
          const answer = await handle(message, upstreamConnection, cancellation.signal).catch(() => frame(FAILURE));
          pending -= 1;
          if (!socket.destroyed) socket.write(answer);
        });
      }
    });
    socket.on("error", () => undefined);
  };

  const server: Server = createServer(serve);
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      done();
    });
  });
  await chmod(socketPath, 0o600);
  log(`[ssh-touch-id] gating agent listening in front of ${upstream}`);
  return {
    socketPath,
    close: () =>
      new Promise<void>((done) => {
        for (const cancellation of connectionCancellations.values()) cancellation.abort();
        for (const socket of connections) socket.destroy();
        server.close(() => {
          void rm(socketPath, { force: true }).finally(done);
        });
      }),
  };
}
