// Run with: pnpm exec tsx --test tests/ssh-touch-id-agent-timeout-cleanup-v153-row-1316.test.ts
// Exercise approval-deadline cleanup against a scratch upstream SSH agent protocol server.
// No user keys or SSH_AUTH_SOCK are read, and no Touch ID prompt is shown.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startSshTouchIdAgent } from "../packages/desktop/src/main/sshTouchIdAgent.ts";

type Timer = ReturnType<typeof setTimeout>;
const APPROVAL_TIMEOUT_MS = 29_731;

function frame(type: number, body: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(5);
  header.writeUInt32BE(body.length + 1, 0);
  header[4] = type;
  return Buffer.concat([header, body]);
}

function sshString(value: Buffer | string): Buffer {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length, 0);
  return Buffer.concat([length, bytes]);
}

const SIGN_REQUEST = frame(
  13,
  Buffer.concat([sshString(sshString("ssh-ed25519")), sshString("data to sign"), Buffer.alloc(4)]),
);

function trackApprovalDeadline(delayMs: number) {
  const scheduled: Timer[] = [];
  const cleared: Timer[] = [];
  let notifyScheduled: (timer: Timer) => void = () => undefined;
  const scheduledOnce = new Promise<Timer>((resolve) => {
    notifyScheduled = resolve;
  });
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((...args: Parameters<typeof globalThis.setTimeout>) => {
    const timer = Reflect.apply(originalSetTimeout, globalThis, args) as Timer;
    if (args[1] === delayMs) {
      scheduled.push(timer);
      notifyScheduled(timer);
    }
    return timer;
  }) as typeof globalThis.setTimeout;
  globalThis.clearTimeout = ((timer: Timer) => {
    if (scheduled.includes(timer)) cleared.push(timer);
    return Reflect.apply(originalClearTimeout, globalThis, [timer]) as void;
  }) as typeof globalThis.clearTimeout;
  return {
    scheduled,
    cleared,
    scheduledOnce,
    restore: () => {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    },
  };
}

function signRequest(socketPath: string) {
  const socket = createConnection(socketPath);
  const answers: number[] = [];
  let buffered = Buffer.alloc(0);
  const response = new Promise<number[]>((resolve) => {
    socket.once("connect", () => socket.write(SIGN_REQUEST));
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32BE(0)) {
        answers.push(buffered[4]!);
        buffered = buffered.subarray(4 + buffered.readUInt32BE(0));
        if (answers.length === 1) socket.end();
      }
    });
    socket.once("close", () => resolve(answers));
    socket.on("error", () => undefined);
  });
  return { socket, response };
}

async function fakeUpstream(socketPath: string) {
  const receivedTypes: number[] = [];
  const server = createServer((socket) => {
    let buffered = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32BE(0)) {
        const length = buffered.readUInt32BE(0);
        receivedTypes.push(buffered[4]!);
        buffered = buffered.subarray(4 + length);
        socket.write(frame(6));
      }
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    receivedTypes,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function waitForClear(cleared: Timer[], timer: Timer): Promise<void> {
  for (let attempt = 0; attempt < 50 && !cleared.includes(timer); attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

test("approval success clears its deadline before forwarding the signature", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-ssh-timer-success-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const upstream = await fakeUpstream(join(home, "u"));
  t.after(upstream.close);
  const gate = await startSshTouchIdAgent({
    socketPath: join(home, "run", "agent.sock"),
    upstreamPath: join(home, "u"),
    gateTimeoutMs: APPROVAL_TIMEOUT_MS,
    approve: async () => true,
  });
  let gateClosed = false;
  const closeGate = async () => {
    if (gateClosed) return;
    gateClosed = true;
    await gate.close();
  };
  t.after(closeGate);

  const deadlines = trackApprovalDeadline(APPROVAL_TIMEOUT_MS);
  t.after(deadlines.restore);
  const { response } = signRequest(gate.socketPath);
  const scheduled = await deadlines.scheduledOnce;
  assert.deepEqual(await response, [6]);
  deadlines.restore();

  assert.deepEqual(deadlines.scheduled, [scheduled]);
  assert.deepEqual(deadlines.cleared, [scheduled]);
  assert.deepEqual(upstream.receivedTypes, [13]);
});

test("declining approval clears its deadline and never reaches the upstream agent", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-ssh-timer-deny-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const upstream = await fakeUpstream(join(home, "u"));
  t.after(upstream.close);
  const gate = await startSshTouchIdAgent({
    socketPath: join(home, "run", "agent.sock"),
    upstreamPath: join(home, "u"),
    gateTimeoutMs: APPROVAL_TIMEOUT_MS,
    approve: async () => false,
  });
  t.after(() => gate.close());

  const deadlines = trackApprovalDeadline(APPROVAL_TIMEOUT_MS);
  t.after(deadlines.restore);
  const { response } = signRequest(gate.socketPath);
  const scheduled = await deadlines.scheduledOnce;
  assert.deepEqual(await response, [5]);
  deadlines.restore();

  assert.deepEqual(deadlines.scheduled, [scheduled]);
  assert.deepEqual(deadlines.cleared, [scheduled]);
  assert.deepEqual(upstream.receivedTypes, []);
});

test("disconnect cancels its approval deadline and ignores a later approval result", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-ssh-timer-disconnect-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const upstream = await fakeUpstream(join(home, "u"));
  t.after(upstream.close);
  let resolveApproval: ((approved: boolean) => void) | undefined;
  let markApprovalStarted: () => void = () => undefined;
  const approvalStarted = new Promise<void>((resolve) => {
    markApprovalStarted = resolve;
  });
  const gate = await startSshTouchIdAgent({
    socketPath: join(home, "run", "agent.sock"),
    upstreamPath: join(home, "u"),
    gateTimeoutMs: APPROVAL_TIMEOUT_MS,
    approve: () => {
      markApprovalStarted();
      return new Promise<boolean>((resolve) => {
        resolveApproval = resolve;
      });
    },
  });
  t.after(() => gate.close());

  const deadlines = trackApprovalDeadline(APPROVAL_TIMEOUT_MS);
  t.after(deadlines.restore);
  const { socket, response } = signRequest(gate.socketPath);
  const scheduled = await deadlines.scheduledOnce;
  await approvalStarted;
  socket.destroy();
  assert.deepEqual(await response, []);
  await waitForClear(deadlines.cleared, scheduled);
  deadlines.restore();
  resolveApproval?.(true);

  assert.deepEqual(deadlines.scheduled, [scheduled]);
  assert.deepEqual(deadlines.cleared, [scheduled]);
  assert.deepEqual(upstream.receivedTypes, []);
});

test("agent shutdown cancels approval deadlines and ignores later approval results", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-ssh-timer-shutdown-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const upstream = await fakeUpstream(join(home, "u"));
  t.after(upstream.close);
  let resolveApproval: ((approved: boolean) => void) | undefined;
  let markApprovalStarted: () => void = () => undefined;
  const approvalStarted = new Promise<void>((resolve) => {
    markApprovalStarted = resolve;
  });
  const gate = await startSshTouchIdAgent({
    socketPath: join(home, "run", "agent.sock"),
    upstreamPath: join(home, "u"),
    gateTimeoutMs: APPROVAL_TIMEOUT_MS,
    approve: () => {
      markApprovalStarted();
      return new Promise<boolean>((resolve) => {
        resolveApproval = resolve;
      });
    },
  });
  let gateClosed = false;
  const closeGate = async () => {
    if (gateClosed) return;
    gateClosed = true;
    await gate.close();
  };
  t.after(closeGate);

  const deadlines = trackApprovalDeadline(APPROVAL_TIMEOUT_MS);
  t.after(deadlines.restore);
  const { response } = signRequest(gate.socketPath);
  const scheduled = await deadlines.scheduledOnce;
  await approvalStarted;
  await closeGate();
  assert.deepEqual(await response, []);
  assert.ok(deadlines.cleared.includes(scheduled), "shutdown clears the approval deadline before returning");
  deadlines.restore();
  resolveApproval?.(true);

  assert.deepEqual(deadlines.scheduled, [scheduled]);
  assert.deepEqual(deadlines.cleared, [scheduled]);
  assert.deepEqual(upstream.receivedTypes, []);
});

test("a timed-out approval fails closed without asking the upstream agent to sign", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-ssh-timer-expire-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const upstream = await fakeUpstream(join(home, "u"));
  t.after(upstream.close);
  const gate = await startSshTouchIdAgent({
    socketPath: join(home, "run", "agent.sock"),
    upstreamPath: join(home, "u"),
    gateTimeoutMs: 15,
    approve: () => new Promise<boolean>(() => undefined),
  });
  t.after(() => gate.close());

  const { response } = signRequest(gate.socketPath);
  assert.deepEqual(await response, [5]);
  assert.deepEqual(upstream.receivedTypes, []);
});

test("a disconnected prompt settles before the next Touch ID prompt starts", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-ssh-timer-serialized-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const upstream = await fakeUpstream(join(home, "u"));
  t.after(upstream.close);
  const approvals: Array<(approved: boolean) => void> = [];
  let markFirstApprovalStarted: () => void = () => undefined;
  const firstApprovalStarted = new Promise<void>((resolve) => {
    markFirstApprovalStarted = resolve;
  });
  let markSecondApprovalStarted: () => void = () => undefined;
  const secondApprovalStarted = new Promise<void>((resolve) => {
    markSecondApprovalStarted = resolve;
  });
  const gate = await startSshTouchIdAgent({
    socketPath: join(home, "run", "agent.sock"),
    upstreamPath: join(home, "u"),
    gateTimeoutMs: 1_000,
    approve: () => {
      const index = approvals.length;
      if (index === 0) markFirstApprovalStarted();
      if (index === 1) markSecondApprovalStarted();
      return new Promise<boolean>((resolve) => approvals.push(resolve));
    },
  });
  t.after(() => gate.close());

  const first = signRequest(gate.socketPath);
  await firstApprovalStarted;
  first.socket.destroy();
  assert.deepEqual(await first.response, []);
  const second = signRequest(gate.socketPath);
  await new Promise<void>((resolve) => setTimeout(resolve, 25));
  assert.equal(approvals.length, 1, "the old native prompt still owns the single-prompt slot");

  approvals[0]!(true);
  await secondApprovalStarted;
  approvals[1]!(true);
  assert.deepEqual(await second.response, [6]);
  assert.deepEqual(upstream.receivedTypes, [13], "the disconnected request never reached the key");
});
