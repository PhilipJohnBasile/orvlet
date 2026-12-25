// Row 1191 live acceptance (specs/orvlet-engine-tensor-ipc-row-1191.md): the Host's media service
// embeds over the real Orvlet Engine's shared-memory tensor ring, started with Main's own process
// starter and the GGUF sentence encoder bge-small-en-v1.5 already in the Hugging Face cache. It
// compares the ring with /v1/embeddings, holds and abandons slots from separate Host processes, sends
// a partial frame, exhausts slots and connections, kills the Engine mid-request, restarts it, and
// measures both transports. Nothing is downloaded. Skipped without the built engine or the encoder.
// ORVLET_TENSOR_IPC_RECEIPT=<path> also writes the measurements as JSON.
// Run: pnpm exec tsx --test tests/orvlet-engine-tensor-ipc-live.test.ts
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, open, writeFile } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import test from "node:test";
import { createOrvletEngineMediaService } from "../packages/services/src/model-provider/orvletEngineMedia.ts";
import {
  ORVLET_ENGINE_TENSOR_IPC_HEADER_BYTES_V153,
  ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153,
  ORVLET_ENGINE_TENSOR_IPC_SLOT_BYTES_V153,
  ORVLET_ENGINE_TENSOR_IPC_SLOT_COUNT_V153,
  orvletEngineTensorIPCAvailableV153,
  orvletEngineTensorIPCRingPathsV153,
  requestOrvletEngineEmbeddingTensorV153,
  type OrvletEngineTensorIPCRingPathsV153,
} from "../packages/services/src/model-provider/orvletEngineTensorIPC.v153.ts";
import { BGE_GGUF, engineModels, liveEngineBinary, liveModelHome, modelOnDisk, startLiveEngine, type LiveEngine } from "./support/engineLiveHarness.ts";

const binary = await liveEngineBinary();
const skip = process.platform !== "darwin" ? "macOS only" : !binary ? "no fresh release engine binary" : !modelOnDisk(BGE_GGUF) ? "no bge-small GGUF" : false;

const texts = Array.from({ length: 64 }, (_, index) => `Passage ${index}: the tensor ring carries embedding number ${index} for the knowledge index.`);

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<number> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await condition()) return Date.now() - started;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`${what} did not happen within ${timeoutMs} ms`);
}

function mediaService(engine: LiveEngine, tensorTransport: boolean) {
  return createOrvletEngineMediaService({ endpoint: async () => ({ baseUrl: engine.baseUrl, token: engine.token }), tensorTransport });
}

function ringPaths(engine: LiveEngine): OrvletEngineTensorIPCRingPathsV153 {
  return orvletEngineTensorIPCRingPathsV153({ baseUrl: engine.baseUrl, token: engine.token });
}

/** A raw Host connection that speaks the control protocol directly, to hold or abandon a slot. */
async function rawConnection(path: string) {
  const socket: Socket = createConnection({ path });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  let buffer = Buffer.alloc(0);
  let closed = false;
  const waiters: Array<() => void> = [];
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    waiters.splice(0).forEach((wake) => wake());
  });
  socket.on("error", () => undefined);
  socket.on("close", () => {
    closed = true;
    waiters.splice(0).forEach((wake) => wake());
  });
  return {
    socket,
    sentBytes: 0,
    receivedFrameBytes: [] as number[],
    send(frame: Record<string, unknown> | string) {
      const line = typeof frame === "string" ? frame : `${JSON.stringify(frame)}\n`;
      this.sentBytes += Buffer.byteLength(line);
      socket.write(line);
    },
    /** The next frame, or null when the Engine closed the connection. */
    async next(timeoutMs = 20_000): Promise<Record<string, unknown> | null> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const index = buffer.indexOf(0x0a);
        if (index >= 0) {
          const line = buffer.subarray(0, index);
          buffer = buffer.subarray(index + 1);
          this.receivedFrameBytes.push(index + 1);
          return JSON.parse(line.toString("utf8")) as Record<string, unknown>;
        }
        if (closed) return null;
        if (Date.now() > deadline) throw new Error("no frame from the engine in time");
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
          setTimeout(resolve, 100);
        });
      }
    },
    get closed() {
      return closed;
    },
  };
}

/** Sends an embed request and returns once the Engine has handed over a slot (not yet released). */
async function holdSlot(engine: LiveEngine, model: string, input: readonly string[]) {
  const connection = await rawConnection(ringPaths(engine).socketPath);
  const requestId = randomUUID();
  connection.send({ protocol: ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153, op: "embed", requestId, token: engine.token, model, texts: input });
  const frame = await connection.next(60_000);
  assert.equal(frame?.op, "tensor", JSON.stringify(frame));
  return { connection, requestId, frame: frame as { slot: number; sequence: string; rows: number; dimensions: number } };
}

/** The slot header fields and whether the slot's first `bytes` data bytes are all zero. */
async function slotState(engine: LiveEngine, slot: number, bytes: number) {
  const file = await open(ringPaths(engine).ringPath, "r");
  try {
    const control = Buffer.alloc(64);
    await file.read(control, 0, 64, 64 + slot * 64);
    const data = Buffer.alloc(bytes);
    await file.read(data, 0, bytes, ORVLET_ENGINE_TENSOR_IPC_HEADER_BYTES_V153 + slot * ORVLET_ENGINE_TENSOR_IPC_SLOT_BYTES_V153);
    return { state: control.readUInt32LE(0), sequence: control.readBigUInt64LE(16), headerZero: control.every((byte) => byte === 0), dataZero: data.every((byte) => byte === 0) };
  } finally {
    await file.close();
  }
}

/** A separate Host process that takes a slot over the ring, reports it, and never releases it. */
function holdingHostProcess(engine: LiveEngine, model: string, input: readonly string[]): { child: ChildProcess; held: Promise<{ slot: number; sequence: string }> } {
  const script = `
    const net = require("node:net");
    const socket = net.createConnection({ path: process.env.RING_SOCKET });
    let buffer = "";
    socket.on("connect", () => socket.write(JSON.stringify({ protocol: "${ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153}", op: "embed",
      requestId: require("node:crypto").randomUUID(), token: process.env.RING_TOKEN, model: process.env.RING_MODEL,
      texts: JSON.parse(process.env.RING_TEXTS) }) + "\\n"));
    socket.on("data", (chunk) => { buffer += chunk; const line = buffer.split("\\n")[0]; if (buffer.includes("\\n")) process.stdout.write(line + "\\n"); });
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["-e", script], {
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, RING_SOCKET: ringPaths(engine).socketPath, RING_TOKEN: engine.token, RING_MODEL: model, RING_TEXTS: JSON.stringify(input) },
  });
  const held = new Promise<{ slot: number; sequence: string }>((resolve, reject) => {
    child.stdout!.once("data", (chunk: Buffer) => {
      const frame = JSON.parse(String(chunk).split("\n")[0]!) as { op: string; slot: number; sequence: string };
      if (frame.op === "tensor") resolve(frame);
      else reject(new Error(String(chunk)));
    });
    child.once("exit", () => reject(new Error("holding Host exited early")));
  });
  return { child, held };
}

function maxDifference(left: readonly Float32Array[], right: readonly Float32Array[]): number {
  assert.equal(left.length, right.length);
  let max = 0;
  left.forEach((row, index) => {
    assert.equal(row.length, right[index]!.length);
    row.forEach((value, column) => (max = Math.max(max, Math.abs(value - right[index]![column]!))));
  });
  return max;
}

function percentile(samples: readonly number[], p: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

test("the Host embeds over the real Engine's tensor ring with bounded ownership, crash cleanup and isolation", { skip, timeout: 600_000 }, async () => {
  const { home, dispose } = await liveModelHome([BGE_GGUF]);
  const receipt: Record<string, unknown> = { binary, model: BGE_GGUF };
  const children: ChildProcess[] = [];
  let engine: LiveEngine | undefined;
  let restarted: LiveEngine | undefined;
  try {
    const probe = await startLiveEngine(binary!, home);
    const model = (await engineModels(probe)).find((entry) => entry.kind === "embedding" && entry.id.includes("bge-small"))?.id;
    await probe.stop();
    assert.ok(model, "the bge-small encoder is listed as an embedding model");
    receipt.modelId = model;

    // The Engine advertises the ring and creates it privately.
    engine = await startLiveEngine(binary!, home, { embeddingModel: model });
    assert.ok(engine.process.capabilities.includes("tensor-ipc"), `capabilities: ${engine.process.capabilities.join(",")}`);
    const paths = ringPaths(engine);
    const directory = await lstat(paths.directoryPath);
    assert.equal(directory.mode & 0o777, 0o700);
    assert.equal((await lstat(paths.socketPath)).mode & 0o777, 0o600);
    assert.equal((await lstat(paths.ringPath)).mode & 0o777, 0o600);
    assert.equal(await orvletEngineTensorIPCAvailableV153({ baseUrl: engine.baseUrl, token: engine.token }), true);

    // Correctness: the ring returns the same vectors as /v1/embeddings for one and 64 texts.
    const ring = mediaService(engine, true);
    const http = mediaService(engine, false);
    const httpAll = await http.embed(texts);
    const ringAll = await ring.embed(texts);
    assert.equal(ringAll.vectors.length, 64);
    assert.equal(ringAll.dimensions, httpAll.dimensions);
    assert.equal(ringAll.promptTokens, httpAll.promptTokens);
    const difference = maxDifference(ringAll.vectors, httpAll.vectors);
    assert.ok(difference <= 1e-6, `ring and HTTP vectors differ by ${difference}`);
    const single = await ring.embed([texts[5]!]);
    const singleDifference = maxDifference(single.vectors, [httpAll.vectors[5]!]);
    assert.ok(singleDifference <= 1e-5, `single-row ring vector differs by ${singleDifference}`);
    receipt.correctness = { rows: 64, dimensions: ringAll.dimensions, maxAbsDifferenceVsHttp: difference, singleRowMaxAbsDifference: singleDifference };

    // Host-owned copies: the vectors stay valid after their slot is reused and zeroed.
    const before = Array.from(ringAll.vectors[0]!);
    for (let index = 0; index < ORVLET_ENGINE_TENSOR_IPC_SLOT_COUNT_V153 * 2; index += 1) await ring.embed([`reuse ${index}`]);
    assert.deepEqual(Array.from(ringAll.vectors[0]!), before);

    // Concurrent requests (as many as the Engine serves at once) each receive only their own vectors.
    const endpoint = { baseUrl: engine.baseUrl, token: engine.token };
    const concurrent = await Promise.all(texts.slice(0, 16).map((text) => requestOrvletEngineEmbeddingTensorV153(endpoint, { model, texts: [text] })));
    const concurrentDifference = Math.max(...concurrent.map((result, index) => maxDifference(result.vectors, [httpAll.vectors[index]!])));
    assert.ok(concurrentDifference <= 1e-5, `a concurrent request received foreign vectors (${concurrentDifference})`);
    receipt.concurrency = { requests: 16, maxAbsDifferenceVsOwnReference: concurrentDifference };

    // The control channel never carries the tensor: frame sizes versus the HTTP body.
    const raw = await holdSlot(engine, model, texts);
    // Transport-only Host cost while the slot is held: one bounded read of the slot into V8 memory.
    const ringFile = await open(paths.ringPath, "r");
    const hostCopyMs: number[] = [];
    for (let index = 0; index < 50; index += 1) {
      const started = process.hrtime.bigint();
      const target = new Uint8Array(raw.frame.rows * raw.frame.dimensions * 4);
      await ringFile.read(target, 0, target.byteLength, ORVLET_ENGINE_TENSOR_IPC_HEADER_BYTES_V153 + raw.frame.slot * ORVLET_ENGINE_TENSOR_IPC_SLOT_BYTES_V153);
      const values = new Float32Array(target.buffer);
      assert.ok(values.every(Number.isFinite));
      hostCopyMs.push(Number(process.hrtime.bigint() - started) / 1e6);
    }
    await ringFile.close();
    raw.connection.send({ protocol: ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153, op: "release", requestId: raw.requestId, sequence: raw.frame.sequence, slot: raw.frame.slot });
    assert.equal((await raw.connection.next())?.op, "released");
    const tensorBytes = raw.frame.rows * raw.frame.dimensions * 4;
    const httpBody = await fetch(`${engine.baseUrl}/embeddings`, {
      method: "POST",
      headers: { Authorization: `Bearer ${engine.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, input: texts, encoding_format: "float" }),
    }).then((response) => response.arrayBuffer());
    // Transport-only Host cost of the same tensor over HTTP: decoding and parsing the JSON body.
    const httpParseMs: number[] = [];
    for (let index = 0; index < 50; index += 1) {
      const started = process.hrtime.bigint();
      const parsed = JSON.parse(new TextDecoder().decode(httpBody)) as { data: { embedding: number[] }[] };
      const vectors = parsed.data.map((entry) => Float32Array.from(entry.embedding));
      assert.equal(vectors.length, 64);
      httpParseMs.push(Number(process.hrtime.bigint() - started) / 1e6);
    }
    const engineToHostControlBytes = raw.connection.receivedFrameBytes.reduce((sum, bytes) => sum + bytes, 0);
    assert.ok(engineToHostControlBytes < 1024, `control frames carried ${engineToHostControlBytes} bytes`);
    raw.connection.socket.destroy();
    receipt.bytes = {
      tensorBytes,
      ringEngineToHostControlBytes: engineToHostControlBytes,
      ringHostToEngineControlBytes: raw.connection.sentBytes,
      httpResponseBodyBytes: httpBody.byteLength,
      hostTransportOnly64Rows: {
        ringSlotCopyMedianMs: percentile(hostCopyMs, 50),
        ringSlotCopyP95Ms: percentile(hostCopyMs, 95),
        httpJsonParseMedianMs: percentile(httpParseMs, 50),
        httpJsonParseP95Ms: percentile(httpParseMs, 95),
        runs: 50,
      },
      copies: {
        ring: "Engine encoder output ([Double]) converted once into the mapped slot; Host one pread of the slot into a V8-owned buffer; no tensor bytes on the socket",
        http: "Engine encoder output formatted as JSON text, sent through TCP loopback, parsed into numbers, then copied into Float32Array",
      },
    };
    // The released slot is zeroed before reuse.
    const releasedSlot = await slotState(engine, raw.frame.slot, tensorBytes);
    assert.ok(releasedSlot.headerZero && releasedSlot.dataZero, "a released slot is zeroed");

    // A Host process killed while it holds a slot: the Engine frees and zeroes it.
    const holder = holdingHostProcess(engine, model, texts.slice(0, 8));
    children.push(holder.child);
    const heldByChild = await holder.held;
    assert.equal((await slotState(engine, heldByChild.slot, 8 * raw.frame.dimensions * 4)).state, 2);
    holder.child.kill("SIGKILL");
    const freedAfterHostDeathMs = await waitFor(async () => {
      const state = await slotState(engine!, heldByChild.slot, 8 * raw.frame.dimensions * 4);
      return state.headerZero && state.dataZero;
    }, 5_000, "the slot of a killed Host being zeroed");
    receipt.hostDeath = { freedAndZeroedMs: freedAfterHostDeathMs };

    // Every slot held by other Host processes: a request waits, then gets the first slot freed.
    const holders = Array.from({ length: ORVLET_ENGINE_TENSOR_IPC_SLOT_COUNT_V153 }, (_, index) => holdingHostProcess(engine!, model, [`holder ${index}`]));
    children.push(...holders.map((entry) => entry.child));
    await Promise.all(holders.map((entry) => entry.held));
    const waitingStarted = Date.now();
    let waitingDone = 0;
    const waiting = ring.embed([texts[9]!]).then((result) => {
      waitingDone = Date.now();
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal(waitingDone, 0, "a request waits while every slot is held");
    const killedAt = Date.now();
    holders[0]!.child.kill("SIGKILL");
    const granted = await waiting;
    assert.ok(maxDifference(granted.vectors, [httpAll.vectors[9]!]) <= 1e-5);
    receipt.backpressure = { waitedMs: waitingDone - waitingStarted, grantedAfterHolderKilledMs: waitingDone - killedAt };
    for (const entry of holders.slice(1)) entry.child.kill("SIGKILL");
    await waitFor(() => holders.every((entry) => !alive(entry.child.pid!)), 5_000, "the holding Hosts exiting");
    // The Engine frees each dead Host's slot once it sees the connection end.
    await waitFor(async () => {
      const states = await Promise.all(Array.from({ length: ORVLET_ENGINE_TENSOR_IPC_SLOT_COUNT_V153 }, (_, slot) => slotState(engine!, slot, 0)));
      return states.every((state) => state.headerZero);
    }, 5_000, "every slot freed after the holders died");

    // The connection limit refuses further connections with `busy`, without touching slots.
    const idle = await Promise.all(Array.from({ length: 16 }, () => rawConnection(paths.socketPath)));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const refused = await rawConnection(paths.socketPath);
    const refusal = await refused.next(5_000);
    assert.equal(refusal?.op, "error");
    assert.equal(refusal?.code, "busy");
    assert.ok(idle.every((connection) => !connection.closed), "the 16 served connections stay open");
    idle.forEach((connection) => connection.socket.destroy());
    refused.socket.destroy();

    // A partial frame is cut off at the frame deadline while other requests keep working.
    const partial = await rawConnection(paths.socketPath);
    const partialStarted = Date.now();
    partial.send(`{"protocol":"${ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153}","op":"embed","requestId":"`);
    await waitFor(async () => (await ring.embed([texts[1]!])).vectors.length === 1, 30_000, "a request served beside a partial frame");
    const partialError = await partial.next(15_000);
    assert.equal(partialError?.code, "protocol", JSON.stringify(partialError));
    assert.equal(await partial.next(5_000), null, "the partial-frame connection is closed after its error");
    receipt.partialFrame = { closedAfterMs: Date.now() - partialStarted };

    // A wrong token and a mismatched release are refused.
    const wrong = await rawConnection(paths.socketPath);
    wrong.send({ protocol: ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153, op: "embed", requestId: randomUUID(), token: "0".repeat(64), model, texts: ["x"] });
    assert.equal((await wrong.next())?.code, "unauthorized");
    const mismatched = await holdSlot(engine, model, ["mismatch"]);
    mismatched.connection.send({ protocol: ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153, op: "release", requestId: randomUUID(), sequence: mismatched.frame.sequence, slot: mismatched.frame.slot });
    assert.equal(await mismatched.connection.next(), null, "a release naming another request ends the connection");
    await waitFor(async () => (await slotState(engine!, mismatched.frame.slot, mismatched.frame.dimensions * 4)).headerZero, 5_000, "the mismatched slot being freed");

    // Measurements: the media service end to end over each transport (Host API, same Engine).
    const measure = async (service: ReturnType<typeof mediaService>, input: readonly string[], runs: number) => {
      for (let index = 0; index < 3; index += 1) await service.embed(input);
      const samples: number[] = [];
      for (let index = 0; index < runs; index += 1) {
        const started = process.hrtime.bigint();
        await service.embed(input);
        samples.push(Number(process.hrtime.bigint() - started) / 1e6);
      }
      return { runs, medianMs: percentile(samples, 50), p95Ms: percentile(samples, 95), samplesMs: samples.map((value) => Number(value.toFixed(3))) };
    };
    receipt.latency = {
      rows1: { ring: await measure(ring, [texts[0]!], 30), http: await measure(http, [texts[0]!], 30) },
      rows64: { ring: await measure(ring, texts, 30), http: await measure(http, texts, 30) },
    };

    // The Engine killed while a Host holds a slot: the Host's connection ends, a new ring request
    // fails instead of hanging, and the next Engine removes the dead Engine's directory.
    const doomed = await holdSlot(engine, model, ["engine death"]);
    const deadPaths = paths;
    const enginePid = engine.process.pid;
    process.kill(enginePid, "SIGKILL");
    assert.equal(await doomed.connection.next(10_000), null, "the Host sees the dead Engine's connection end");
    await waitFor(() => !alive(enginePid), 5_000, "the Engine exiting");
    assert.ok(existsSync(deadPaths.directoryPath), "a killed Engine cannot remove its own ring directory");
    const failedStarted = Date.now();
    await assert.rejects(ring.embed(["after engine death"]));
    receipt.engineDeath = { failedAfterMs: Date.now() - failedStarted, staleDirectoryLeft: true };
    engine = undefined;

    restarted = await startLiveEngine(binary!, home, { embeddingModel: model });
    assert.ok(restarted.process.capabilities.includes("tensor-ipc"));
    assert.equal(existsSync(deadPaths.directoryPath), false, "the restarted Engine removed the dead Engine's ring");
    assert.notEqual(ringPaths(restarted).directoryPath, deadPaths.directoryPath);
    const afterRestart = await mediaService(restarted, true).embed(texts);
    const restartDifference = maxDifference(afterRestart.vectors, httpAll.vectors);
    assert.ok(restartDifference <= 1e-6);
    receipt.restart = { staleDirectoryRemoved: true, maxAbsDifferenceVsFirstEngine: restartDifference };

    // A clean stop removes the ring directory.
    const restartedPaths = ringPaths(restarted);
    await restarted.stop();
    restarted = undefined;
    await waitFor(() => !existsSync(restartedPaths.directoryPath), 5_000, "the stopped Engine removing its ring");
    receipt.cleanStopRemovesDirectory = true;

    console.log(`[1191] ${JSON.stringify(receipt)}`);
    if (process.env.ORVLET_TENSOR_IPC_RECEIPT) await writeFile(process.env.ORVLET_TENSOR_IPC_RECEIPT, `${JSON.stringify(receipt, null, 2)}\n`);
  } finally {
    for (const child of children) if (child.pid && alive(child.pid)) child.kill("SIGKILL");
    await engine?.stop().catch(() => undefined);
    await restarted?.stop().catch(() => undefined);
    await dispose();
  }
});
