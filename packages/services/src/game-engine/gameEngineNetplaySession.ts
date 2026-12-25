// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Two-client rollback netplay over real sockets (specs/game-engine-mode.md, row 2882). Two clients, each with its own
// copy of the project's portable core, its own UDP socket and its own prediction and rollback, play a session
// through a relay on loopback that delays every datagram (latency plus jitter) and drops a share of them. UDP is
// unreliable, so every datagram carries all the sender's inputs the receiver has not acknowledged yet. The session
// passes only when both clients end on the same frame digest as the in-order reference simulation.
import { randomUUID } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { GameNetplayReport } from "@orvlet/shared/game-engine-mode";

interface InputState { left: boolean; right: boolean; jump: boolean; start: boolean }
interface CoreModule {
  createState(seed: number): unknown;
  step(state: unknown, input: InputState, input2?: InputState): unknown;
  digest(state: unknown): number;
}

export interface NetplaySessionOptions {
  frames?: number;
  /** One-way latency in frames at 60 Hz (16.7 ms each); the relay delays each datagram by this plus jitter. */
  latencyFrames?: number;
  lossPercent?: number;
  seed?: number;
}

const FRAME_MS = 4; // the session runs faster than real time; latency is scaled to keep its length in frames.
const MAX_PREDICTION = 90;

function pattern(index: number, phase: number): InputState {
  const step = (index + phase) % 96;
  return { left: false, right: step < 60, jump: step >= 56 && step < 60, start: false };
}
const pack = (input: InputState): number => (input.left ? 1 : 0) | (input.right ? 2 : 0) | (input.jump ? 4 : 0) | (input.start ? 8 : 0);
const unpack = (bits: number): InputState => ({ left: (bits & 1) !== 0, right: (bits & 2) !== 0, jump: (bits & 4) !== 0, start: (bits & 8) !== 0 });
const clone = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown;

class Client {
  readonly id: number;
  private readonly core: CoreModule;
  private readonly socket: Socket;
  private readonly relayPort: number;
  state: unknown;
  frame = 0;
  rollbacks = 0;
  resimulated = 0;
  maxDepth = 0;
  sent = 0;
  private readonly local: number[] = [];
  private readonly remoteUsed: number[] = [];
  private readonly remoteConfirmed: (number | undefined)[] = [];
  private readonly checkpoints = new Map<number, unknown>();
  private lastRemote = 0;
  private remoteAck = 0; // how many of OUR frames the peer has confirmed
  private firstWrongFrame: number | null = null;

  constructor(id: number, core: CoreModule, socket: Socket, relayPort: number, seed: number) {
    this.id = id;
    this.core = core;
    this.socket = socket;
    this.relayPort = relayPort;
    this.state = core.createState(seed);
    this.checkpoints.set(0, clone(this.state));
    this.lastRemote = pack(pattern(0, id === 0 ? 37 : 0));
    socket.on("message", (message) => this.receive(message));
  }

  private inputsFor(frame: number): [InputState, InputState] {
    const mine = unpack(this.local[frame]!);
    const theirs = unpack(this.remoteConfirmed[frame] ?? this.remoteUsed[frame]!);
    return this.id === 0 ? [mine, theirs] : [theirs, mine];
  }

  /** Datagram: [ackedRemoteFrames u16][fromFrame u16][count u8][inputs...] carrying every unacknowledged local input. */
  private send(): void {
    const from = this.remoteAck;
    const count = Math.min(255, this.local.length - from);
    const buffer = Buffer.alloc(5 + count);
    buffer.writeUInt16BE(this.confirmedPrefix() & 0xffff, 0);
    buffer.writeUInt16BE(from & 0xffff, 2);
    buffer.writeUInt8(count, 4);
    for (let index = 0; index < count; index += 1) buffer.writeUInt8(this.local[from + index]!, 5 + index);
    this.sent += 1;
    this.socket.send(Buffer.concat([Buffer.from([this.id]), buffer]), this.relayPort, "127.0.0.1");
  }

  private confirmedPrefix(): number {
    let prefix = 0;
    while (this.remoteConfirmed[prefix] !== undefined) prefix += 1;
    return prefix;
  }

  private receive(message: Buffer): void {
    if (message.length < 6) return;
    const ack = message.readUInt16BE(1);
    const from = message.readUInt16BE(3);
    const count = message.readUInt8(5);
    this.remoteAck = Math.max(this.remoteAck, ack);
    for (let index = 0; index < count; index += 1) {
      const frame = from + index;
      if (this.remoteConfirmed[frame] !== undefined) continue;
      const bits = message.readUInt8(6 + index);
      this.remoteConfirmed[frame] = bits;
      this.lastRemote = bits;
      if (frame < this.frame && this.remoteUsed[frame] !== bits && (this.firstWrongFrame === null || frame < this.firstWrongFrame)) this.firstWrongFrame = frame;
    }
  }

  /** Advance one frame when the prediction window allows; roll back first if a confirmed input contradicts the guess. */
  tick(): boolean {
    this.rollbackIfNeeded();
    if (this.frame - this.confirmedPrefix() >= MAX_PREDICTION) {
      this.send();
      return false;
    }
    const frame = this.frame;
    this.local[frame] = pack(pattern(frame, this.id === 0 ? 0 : 37));
    this.remoteUsed[frame] = this.remoteConfirmed[frame] ?? this.lastRemote;
    const [a, b] = this.inputsFor(frame);
    this.state = this.core.step(this.state, a, b);
    this.frame += 1;
    this.checkpoints.set(this.frame, clone(this.state));
    this.checkpoints.delete(this.frame - 400);
    this.send();
    return true;
  }

  private rollbackIfNeeded(): void {
    const wrong = this.firstWrongFrame;
    if (wrong === null) return;
    this.firstWrongFrame = null;
    const checkpoint = this.checkpoints.get(wrong);
    if (checkpoint === undefined) return;
    this.maxDepth = Math.max(this.maxDepth, this.frame - wrong);
    let replayed: unknown = clone(checkpoint);
    for (let frame = wrong; frame < this.frame; frame += 1) {
      this.remoteUsed[frame] = this.remoteConfirmed[frame] ?? this.remoteUsed[frame]!;
      const [a, b] = this.inputsFor(frame);
      replayed = this.core.step(replayed, a, b);
      this.checkpoints.set(frame + 1, clone(replayed));
      this.resimulated += 1;
    }
    this.state = replayed;
    this.rollbacks += 1;
  }

  /** After the last frame: keep exchanging until every peer input is confirmed, then settle the state. */
  settled(total: number): boolean {
    this.rollbackIfNeeded();
    this.send();
    return this.confirmedPrefix() >= total && this.firstWrongFrame === null && this.frame >= total;
  }

  digest(): number {
    return this.core.digest(this.state);
  }

  close(): void {
    this.socket.close();
  }
}

function bind(): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createSocket("udp4");
    socket.once("error", reject);
    socket.bind(0, "127.0.0.1", () => resolve(socket));
  });
}

export async function runNetplaySession(root: string, options: NetplaySessionOptions = {}): Promise<GameNetplayReport> {
  const corePath = join(root, "dist/core.mjs");
  const version = (await readFile(corePath)).length;
  const core = (await import(`${pathToFileURL(corePath).href}?v=${version}-${Date.now()}`)) as unknown as CoreModule;
  const frames = Math.max(1, Math.min(20_000, options.frames ?? 900));
  const latencyFrames = Math.max(0, Math.min(60, options.latencyFrames ?? 4));
  const loss = Math.max(0, Math.min(100, options.lossPercent ?? 5));
  const seed = options.seed ?? 7;
  const latencyMs = latencyFrames * FRAME_MS;
  const jitterMs = Math.round(latencyMs / 4);

  const relay = await bind();
  const socketA = await bind();
  const socketB = await bind();
  const ports = [socketA.address().port, socketB.address().port];
  let delivered = 0;
  let dropped = 0;
  let relayed = 0;
  let rng = 0x2545f491;
  const random = () => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return rng / 4294967296;
  };
  const timers = new Set<NodeJS.Timeout>();
  relay.on("message", (message) => {
    relayed += 1;
    if (random() * 100 < loss) {
      dropped += 1;
      return;
    }
    const to = ports[message[0] === 0 ? 1 : 0]!;
    const delay = Math.max(0, latencyMs + (random() * 2 - 1) * jitterMs);
    const timer = setTimeout(() => {
      timers.delete(timer);
      delivered += 1;
      relay.send(message, to, "127.0.0.1");
    }, delay);
    timers.add(timer);
  });
  const relayPort = relay.address().port;
  const a = new Client(0, core, socketA, relayPort, seed);
  const b = new Client(1, core, socketB, relayPort, seed);
  try {
    // Both clients tick on their own timers (slightly offset), like two machines; datagrams cross the relay.
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 120_000;
      const clients = [a, b];
      let offset = 0;
      const loop = () => {
        for (const client of clients) {
          if (client.frame < frames) client.tick();
          else client.settled(frames);
        }
        offset += 1;
        if (clients.every((client) => client.frame >= frames && client.settled(frames))) resolve();
        else if (Date.now() > deadline) reject(new Error("The two clients did not converge within two minutes."));
        else setTimeout(loop, FRAME_MS + (offset % 2));
      };
      loop();
    });
    // The in-order reference: both players' true inputs, no network.
    let reference = core.createState(seed);
    for (let frame = 0; frame < frames; frame += 1) reference = core.step(reference, pattern(frame, 0), pattern(frame, 37));
    const digestA = a.digest();
    const digestB = b.digest();
    const referenceDigest = core.digest(reference);
    const match = digestA === digestB && digestB === referenceDigest;
    return {
      version: 1,
      id: `netplay-${randomUUID().slice(0, 8)}`,
      createdAt: new Date().toISOString(),
      mode: "rollback",
      frames,
      latencyFrames,
      lossPercent: loss,
      rollbacks: a.rollbacks + b.rollbacks,
      resimulatedFrames: a.resimulated + b.resimulated,
      maxRollbackDepth: Math.min(120, Math.max(a.maxDepth, b.maxDepth)),
      digestMatch: match,
      finalDigestA: digestA,
      finalDigestB: digestB,
      players: 2,
      transport: "udp",
      network: { sent: a.sent + b.sent, delivered, dropped, latencyMs, jitterMs },
      notes: [
        `two clients with their own sockets and cores over a loopback relay: ${latencyMs} ms one-way latency (+/-${jitterMs} ms jitter) and ${loss}% datagram loss, no retransmit (each datagram repeats every unacknowledged input)`,
        `${relayed} datagrams entered the relay, ${dropped} were dropped, ${delivered} delivered`,
        match ? "both clients matched the in-order reference" : "the clients diverged from the in-order reference",
      ],
    };
  } finally {
    for (const timer of timers) clearTimeout(timer);
    a.close();
    b.close();
    relay.close();
  }
}
