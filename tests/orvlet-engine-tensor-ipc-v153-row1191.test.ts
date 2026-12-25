// The Host side of the Engine tensor ring (specs/orvlet-engine-tensor-ipc-row-1191.md) against a
// scripted Engine peer: a real private directory, Unix socket and ring file, written the way the
// Engine writes them. The real Engine is exercised by tests/orvlet-engine-tensor-ipc-live.test.ts.
// Run: pnpm exec tsx --test tests/orvlet-engine-tensor-ipc-v153-row1191.test.ts
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import test from "node:test";
import { createOrvletEngineMediaService } from "../packages/services/src/model-provider/orvletEngineMedia.ts";
import {
  ORVLET_ENGINE_TENSOR_IPC_HEADER_BYTES_V153,
  ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153,
  ORVLET_ENGINE_TENSOR_IPC_RING_BYTES_V153,
  ORVLET_ENGINE_TENSOR_IPC_SLOT_BYTES_V153,
  ORVLET_ENGINE_TENSOR_IPC_SLOT_COUNT_V153,
  OrvletEngineTensorIPCErrorV153,
  orvletEngineTensorIPCAvailableV153,
  orvletEngineTensorIPCRingPathsV153,
  requestOrvletEngineEmbeddingTensorV153,
  validateOrvletEngineTensorIPCRingHeaderV153,
  type OrvletEngineTensorIPCEndpointV153,
} from "../packages/services/src/model-provider/orvletEngineTensorIPC.v153.ts";

const darwin = process.platform === "darwin";

function endpoint(token = createHash("sha256").update(randomUUID()).digest("hex")): OrvletEngineTensorIPCEndpointV153 {
  return { baseUrl: "http://127.0.0.1:32147/v1", token };
}

function header(generation: string): Buffer {
  const bytes = Buffer.alloc(ORVLET_ENGINE_TENSOR_IPC_HEADER_BYTES_V153);
  Buffer.from("OVTRNG1\0", "ascii").copy(bytes);
  bytes.writeUInt32LE(1, 8);
  bytes.writeUInt32LE(ORVLET_ENGINE_TENSOR_IPC_SLOT_COUNT_V153, 12);
  bytes.writeUInt32LE(64, 16);
  bytes.writeUInt32LE(4096, 20);
  Buffer.from(generation, "hex").copy(bytes, 24);
  return bytes;
}

function readLine(socket: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    let pending = Buffer.alloc(0);
    const data = (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      const newline = pending.indexOf(0x0a);
      if (newline < 0) return;
      socket.off("data", data);
      resolve(pending.subarray(0, newline).toString("utf8"));
    };
    socket.on("data", data);
    socket.once("error", reject);
    socket.once("close", () => reject(new Error("closed")));
  });
}

/** A scripted Engine: real private directory, socket and ring file under a short root. */
async function scriptedEngine(current: OrvletEngineTensorIPCEndpointV153) {
  const root = await mkdtemp("/tmp/orvlet-ring-ts-");
  const paths = orvletEngineTensorIPCRingPathsV153(current, process.getuid?.(), root);
  await mkdir(paths.directoryPath, { mode: 0o700 });
  const ringBytes = Buffer.alloc(ORVLET_ENGINE_TENSOR_IPC_RING_BYTES_V153);
  header(paths.generation).copy(ringBytes);
  await writeFile(paths.ringPath, ringBytes, { mode: 0o600, flag: "wx" });
  const ring = await open(paths.ringPath, "r+");
  const server: Server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
    server.listen(paths.socketPath);
  });
  await chmod(paths.socketPath, 0o600);
  const closed: string[] = [];
  server.on("connection", (socket) => socket.on("close", () => closed.push("closed")));
  /** Writes a slot as the Engine does: header (state, rows, dims, bytes, sequence, request id), then data. */
  const writeSlot = async (slot: number, values: number[][], sequence: bigint, requestId: string) => {
    const rows = values.length;
    const dims = values[0]!.length;
    const data = Buffer.from(new Float32Array(values.flat()).buffer);
    await ring.write(data, 0, data.length, ORVLET_ENGINE_TENSOR_IPC_HEADER_BYTES_V153 + slot * ORVLET_ENGINE_TENSOR_IPC_SLOT_BYTES_V153);
    const control = Buffer.alloc(64);
    control.writeUInt32LE(2, 0);
    control.writeUInt32LE(rows, 4);
    control.writeUInt32LE(dims, 8);
    control.writeUInt32LE(rows * dims * 4, 12);
    control.writeBigUInt64LE(sequence, 16);
    Buffer.from(requestId.replaceAll("-", ""), "hex").copy(control, 24);
    await ring.write(control, 0, 64, 64 + slot * 64);
  };
  return {
    root,
    paths,
    server,
    closed,
    writeSlot,
    ring,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await ring.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("derives a short per-engine private path without placing the bearer token in it", () => {
  const current = endpoint("b".repeat(64));
  const paths = orvletEngineTensorIPCRingPathsV153(current, 501);
  assert.equal(paths.generation, createHash("sha256").update(current.token).digest("hex").slice(0, 32));
  assert.equal(paths.directoryPath, `/tmp/ovt-501-32147-${paths.generation}`);
  assert.ok(!paths.directoryPath.includes(current.token));
  assert.throws(() => orvletEngineTensorIPCRingPathsV153({ ...current, baseUrl: "http://192.168.1.2:32147/v1" }, 501), /loopback/u);
  assert.throws(() => orvletEngineTensorIPCRingPathsV153({ ...current, token: "not-a-token" }, 501), /authenticated/u);
});

test("validates the fixed ring header and engine generation", () => {
  const paths = orvletEngineTensorIPCRingPathsV153(endpoint(), 501);
  const bytes = header(paths.generation);
  validateOrvletEngineTensorIPCRingHeaderV153(bytes, paths.generation);
  assert.throws(() => validateOrvletEngineTensorIPCRingHeaderV153(bytes, "0".repeat(32)), /header is invalid/u);
  bytes[0] = 0;
  assert.throws(() => validateOrvletEngineTensorIPCRingHeaderV153(bytes, paths.generation), /header is invalid/u);
});

test("copies the slot into Host-owned vectors, then releases exactly that slot", { skip: !darwin }, async () => {
  const current = endpoint();
  const engine = await scriptedEngine(current);
  let release: Record<string, unknown> | undefined;
  engine.server.on("connection", (socket) => {
    void (async () => {
      const request = JSON.parse(await readLine(socket)) as Record<string, unknown>;
      assert.equal(request.protocol, ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153);
      assert.equal(request.op, "embed");
      assert.equal(request.token, current.token);
      assert.deepEqual(request.texts, ["first", "second"]);
      const requestId = request.requestId as string;
      await engine.writeSlot(2, [[0.25, -0.5, 0.75], [0.125, 0.5, -0.875]], 9n, requestId);
      socket.write(`${JSON.stringify({ protocol: ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153, op: "tensor", requestId, model: "encoder",
        sequence: "9", slot: 2, rows: 2, dimensions: 3, promptTokens: 7 })}\n`);
      release = JSON.parse(await readLine(socket)) as Record<string, unknown>;
      socket.end(`${JSON.stringify({ protocol: ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153, op: "released", requestId, sequence: "9", slot: 2 })}\n`);
    })().catch(() => socket.destroy());
  });
  try {
    assert.equal(await orvletEngineTensorIPCAvailableV153(current, { root: engine.root }), true);
    const result = await requestOrvletEngineEmbeddingTensorV153(current, { model: "encoder", texts: ["first", "second"] }, { root: engine.root });
    assert.deepEqual(release, { protocol: ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153, op: "release", requestId: release?.requestId, sequence: "9", slot: 2 });
    assert.equal(result.dimensions, 3);
    assert.equal(result.promptTokens, 7);
    assert.deepEqual([...result.vectors[0]!], [0.25, -0.5, 0.75]);
    assert.deepEqual([...result.vectors[1]!], [0.125, 0.5, -0.875]);
    // The vectors are a copy: the Engine reusing the slot afterwards cannot change them.
    await engine.ring.write(Buffer.alloc(24), 0, 24, ORVLET_ENGINE_TENSOR_IPC_HEADER_BYTES_V153 + 2 * ORVLET_ENGINE_TENSOR_IPC_SLOT_BYTES_V153);
    assert.deepEqual([...result.vectors[0]!], [0.25, -0.5, 0.75]);
    assert.equal(result.vectors[0]!.buffer, result.vectors[1]!.buffer, "one Host buffer per answer");
    assert.equal(result.vectors[0]!.buffer.byteLength, 24);
  } finally {
    await engine.close();
  }
});

test("refuses a slot that names another sequence or request, and metadata beyond the slot", { skip: !darwin }, async () => {
  for (const variant of ["sequence", "request", "dimensions"] as const) {
    const current = endpoint();
    const engine = await scriptedEngine(current);
    engine.server.on("connection", (socket) => {
      void (async () => {
        const request = JSON.parse(await readLine(socket)) as { requestId: string };
        const slotOwner = variant === "request" ? randomUUID() : request.requestId;
        await engine.writeSlot(0, [[1, 2, 3]], variant === "sequence" ? 10n : 9n, slotOwner);
        socket.write(`${JSON.stringify({ protocol: ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153, op: "tensor", requestId: request.requestId,
          model: "encoder", sequence: "9", slot: 0, rows: 1, dimensions: variant === "dimensions" ? 4097 : 3, promptTokens: 1 })}\n`);
      })().catch(() => socket.destroy());
    });
    try {
      await assert.rejects(
        requestOrvletEngineEmbeddingTensorV153(current, { model: "encoder", texts: ["text"] }, { root: engine.root }),
        (error: unknown) => error instanceof OrvletEngineTensorIPCErrorV153 && error.code === "protocol",
        variant,
      );
    } finally {
      await engine.close();
    }
  }
});

test("maps Engine error codes and never echoes the token", { skip: !darwin }, async () => {
  for (const [code, expected] of [["busy", "busy"], ["unauthorized", "authorization"], ["invalid_request", "invalid_input"],
    ["embedding_failed", "embedding_failed"], ["protocol", "protocol"]] as const) {
    const current = endpoint();
    const engine = await scriptedEngine(current);
    engine.server.on("connection", (socket) => {
      void readLine(socket).then((line) => {
        const { requestId } = JSON.parse(line) as { requestId: string };
        socket.end(`${JSON.stringify({ protocol: ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153, op: "error", requestId, code,
          message: `refused ${current.token}` })}\n`);
      });
    });
    try {
      await assert.rejects(
        requestOrvletEngineEmbeddingTensorV153(current, { model: "encoder", texts: ["text"] }, { root: engine.root }),
        (error: unknown) => error instanceof OrvletEngineTensorIPCErrorV153 && error.code === expected && !error.message.includes(current.token),
      );
    } finally {
      await engine.close();
    }
  }
});

test("cancelling closes the connection so the Engine frees the slot", { skip: !darwin }, async () => {
  const current = endpoint();
  const engine = await scriptedEngine(current);
  engine.server.on("connection", (socket) => void readLine(socket).catch(() => undefined));
  const controller = new AbortController();
  try {
    const pending = requestOrvletEngineEmbeddingTensorV153(current, { model: "encoder", texts: ["text"], signal: controller.signal }, { root: engine.root });
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(pending, (error: unknown) => error instanceof OrvletEngineTensorIPCErrorV153 && error.code === "cancelled");
    for (let attempt = 0; attempt < 50 && engine.closed.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(engine.closed.length, 1, "the Engine sees the connection end");
  } finally {
    await engine.close();
  }
});

test("a missing ring is unavailable and a ring with the wrong mode is refused", { skip: !darwin }, async () => {
  const current = endpoint();
  const root = await mkdtemp("/tmp/orvlet-ring-ts-");
  try {
    assert.equal(await orvletEngineTensorIPCAvailableV153(current, { root }), false);
    await assert.rejects(requestOrvletEngineEmbeddingTensorV153(current, { model: "encoder", texts: ["text"] }, { root }),
      (error: unknown) => error instanceof OrvletEngineTensorIPCErrorV153 && error.code === "unavailable");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  const engine = await scriptedEngine(current);
  try {
    await chmod(engine.paths.ringPath, 0o644);
    assert.equal(await orvletEngineTensorIPCAvailableV153(current, { root: engine.root }), false);
    await assert.rejects(requestOrvletEngineEmbeddingTensorV153(current, { model: "encoder", texts: ["text"] }, { root: engine.root }),
      (error: unknown) => error instanceof OrvletEngineTensorIPCErrorV153 && error.code === "authorization");
  } finally {
    await engine.close();
  }
});

test("the media service embeds over the ring when the Engine has one, and over HTTP otherwise", { skip: !darwin }, async () => {
  const current = endpoint();
  const engine = await scriptedEngine(current);
  engine.server.on("connection", (socket) => {
    void (async () => {
      const request = JSON.parse(await readLine(socket)) as { requestId: string; texts: string[] };
      await engine.writeSlot(1, request.texts.map((_, row) => [row, 1]), 3n, request.requestId);
      socket.write(`${JSON.stringify({ protocol: ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153, op: "tensor", requestId: request.requestId,
        model: "encoder", sequence: "3", slot: 1, rows: request.texts.length, dimensions: 2, promptTokens: 4 })}\n`);
      await readLine(socket);
      socket.end(`${JSON.stringify({ protocol: ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153, op: "released", requestId: request.requestId, sequence: "3", slot: 1 })}\n`);
    })().catch(() => socket.destroy());
  });
  const paths: string[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    paths.push(url.pathname);
    if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "encoder", capabilities: ["embeddings"] }] });
    const body = JSON.parse(String(init?.body)) as { input: string[] };
    return Response.json({ model: "encoder", data: body.input.map((_, index) => ({ index, embedding: [index, 2] })), usage: { prompt_tokens: 2 } });
  }) as typeof fetch;
  try {
    const withRing = createOrvletEngineMediaService({ endpoint: async () => ({ ...current, generation: 1 }), fetch: fakeFetch,
      tensorTransport: true, tensorRingRoot: engine.root });
    const ringResult = await withRing.embed(["a", "b"]);
    assert.deepEqual(ringResult.vectors.map((vector) => [...vector]), [[0, 1], [1, 1]]);
    assert.deepEqual(paths, ["/v1/models"], "the vectors came over the ring, not /v1/embeddings");

    paths.length = 0;
    const withoutRing = createOrvletEngineMediaService({ endpoint: async () => ({ ...endpoint(), generation: 2 }), fetch: fakeFetch,
      tensorTransport: true, tensorRingRoot: engine.root });
    const httpResult = await withoutRing.embed(["a", "b"]);
    assert.ok(httpResult.vectors.every((vector) => vector instanceof Float32Array));
    assert.deepEqual(httpResult.vectors.map((vector) => [...vector]), [[0, 2], [1, 2]]);
    assert.deepEqual(paths, ["/v1/models", "/v1/embeddings"], "an Engine without a ring is used over HTTP");
  } finally {
    await engine.close();
  }
});
