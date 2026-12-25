// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Service tests for Weight-Space Programming KLD quantization search (row 3273).
// Run with: pnpm exec tsx --test packages/services/test/wspKldQuantizeService.row3273.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WspKldError } from "@orvlet/shared/wsp-kld-quantization";
import { visitSafetensors } from "../src/weight-space/safetensorsCheckpoint.js";
import { runWspKldQuantizeSession, verifyWspKldReceipt } from "../src/weight-space/wspKldQuantizeService.js";

function makeFloat32Tensor(rows: number, cols: number, seed: number, outlierMagnitude = 0): Buffer {
  const buf = Buffer.alloc(rows * cols * 4);
  let state = seed >>> 0;
  for (let i = 0; i < rows * cols; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    let value = ((state / 4294967296) * 2 - 1) * 0.25;
    if (outlierMagnitude > 0 && i % cols === 0) value = (i % 2 === 0 ? 1 : -1) * outlierMagnitude;
    buf.writeFloatLE(value, i * 4);
  }
  return buf;
}

function buildTestSafetensors(): Buffer {
  const specs = [
    { name: "model.embed_tokens.weight", shape: [8, 64], data: makeFloat32Tensor(8, 64, 11, 3.8) },
    { name: "model.layers.0.self_attn.q_proj.weight", shape: [8, 64], data: makeFloat32Tensor(8, 64, 22, 1.4) },
    { name: "model.layers.0.mlp.down_proj.weight", shape: [8, 64], data: makeFloat32Tensor(8, 64, 33, 2.9) },
    { name: "model.layers.0.mlp.up_proj.weight", shape: [8, 64], data: makeFloat32Tensor(8, 64, 44, 0) },
    { name: "model.layers.0.mlp.gate_proj.weight", shape: [8, 64], data: makeFloat32Tensor(8, 64, 55, 0) },
    { name: "model.norm.weight", shape: [64], data: makeFloat32Tensor(1, 64, 66, 0) },
  ];
  const header: Record<string, unknown> = { __metadata__: { format: "pt" } };
  let offset = 0;
  for (const spec of specs) {
    header[spec.name] = { dtype: "F32", shape: spec.shape, data_offsets: [offset, offset + spec.data.byteLength] };
    offset += spec.data.byteLength;
  }
  const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
  const prefix = Buffer.alloc(8);
  prefix.writeBigUInt64LE(BigInt(headerBytes.byteLength));
  return Buffer.concat([prefix, headerBytes, ...specs.map((s) => s.data)]);
}

test("offline safetensors WSP-KLD session beats uniform baseline, writes signed receipt, and detects tampering", async () => {
  const root = await mkdtemp(join(tmpdir(), "wsp-kld-service-"));
  try {
    const weightsDir = join(root, "weights");
    const workspaceDir = join(root, "workspace");
    await Promise.all([mkdir(weightsDir, { recursive: true }), mkdir(workspaceDir, { recursive: true })]);
    const checkpointPath = join(weightsDir, "tiny.safetensors");
    const checkpointBytes = buildTestSafetensors();
    await writeFile(checkpointPath, checkpointBytes);

    const result = await runWspKldQuantizeSession({
      checkpointPath,
      workspacePath: workspaceDir,
      targetBpw: 4.5,
      stepCap: 12,
      calibrationSet: "text-code-mixed",
      rebalanceEnabled: true,
      now: () => new Date("2026-11-21T03:00:00.000Z"),
    });

    assert.ok(result.receiptPath, "workspace run persists a signed receipt");
    assert.equal(result.receipt.kind, "wsp-kld-quantization");
    assert.equal(result.receipt.integrity.ok, true);
    assert.equal(result.receipt.integrity.mismatches.length, 0);
    assert.equal(result.receipt.beatUniformBaseline, true, "mixed-precision + rebalancing should beat uniform baseline KLD");
    assert.ok(result.receipt.best.kld < result.receipt.baseline.kld);
    assert.ok(result.receipt.best.averageBpw <= 4.52);
    assert.ok(result.receipt.stepsExecuted <= 12);
    assert.ok(result.receipt.signature?.keyId);

    // Source file must remain untouched byte-for-byte.
    const afterBytes = await readFile(checkpointPath);
    assert.equal(Buffer.compare(afterBytes, checkpointBytes), 0);

    // Receipt verifies offline.
    const verified = await verifyWspKldReceipt(result.receiptPath);
    assert.equal(verified.ok, true, verified.error);
    assert.equal(verified.receiptHash, result.receipt.receiptHash);

    // Tampering with receipt content fails SHA-256 / Ed25519 verification closed.
    const tampered = JSON.parse(await readFile(result.receiptPath, "utf8")) as Record<string, unknown>;
    tampered.targetBpw = 8.0;
    await writeFile(result.receiptPath, JSON.stringify(tampered, null, 2));
    const failedVerify = await verifyWspKldReceipt(result.receiptPath);
    assert.equal(failedVerify.ok, false);
    assert.match(failedVerify.error ?? "", /SHA-256 hash/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("service fails closed when baseline evaluator corrupts shapes or returns non-finite logits", async () => {
  const root = await mkdtemp(join(tmpdir(), "wsp-kld-failclosed-"));
  try {
    const checkpointPath = join(root, "tiny.safetensors");
    await writeFile(checkpointPath, buildTestSafetensors());

    await assert.rejects(
      () =>
        runWspKldQuantizeSession({
          checkpointPath,
          targetBpw: 4.5,
          stepCap: 4,
          calibrationSet: "code-heavy",
          evaluator: {
            evaluate: () => ({
              referenceLogits: [[1, 2, 3]],
              candidateLogits: [[1, 2, 3]],
              reportedShapes: { "model.embed_tokens.weight": [8, 32] },
            }),
          },
        }),
      WspKldError,
    );

    await assert.rejects(
      () =>
        runWspKldQuantizeSession({
          checkpointPath,
          targetBpw: 4.5,
          stepCap: 4,
          calibrationSet: "text-general",
          evaluator: {
            evaluate: () => ({
              referenceLogits: [[1, 2, 3]],
              candidateLogits: [[1, Number.NaN, 3]],
            }),
          },
        }),
      WspKldError,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("inspects bounded tensor slices beyond 2 GiB and rejects a checkpoint above 16 GiB", async () => {
  const root = await mkdtemp(join(tmpdir(), "wsp-large-"));
  try {
    const path = join(root, "sparse.safetensors");
    const boundary = 2 ** 31;
    const header = Buffer.from(JSON.stringify({
      padding: { dtype: "U8", shape: [boundary], data_offsets: [0, boundary] },
      tail: { dtype: "F32", shape: [1], data_offsets: [boundary, boundary + 4] },
    }));
    const prefix = Buffer.alloc(8);
    prefix.writeBigUInt64LE(BigInt(header.length));
    await writeFile(path, Buffer.concat([prefix, header]));
    const handle = await open(path, "r+");
    try {
      const end = Buffer.alloc(4);
      end.writeFloatLE(17.25);
      await handle.write(end, 0, 4, 8 + header.length + boundary);
      const source = await visitSafetensors(path, async (entry, sample) => {
        if (entry.name === "tail") assert.deepEqual(await sample(1, 1), [[17.25]]);
      });
      assert.equal(source.bytes, 8 + header.length + boundary + 4);
      await handle.truncate(16 * 1024 ** 3 + 1);
      await assert.rejects(visitSafetensors(path, async () => {}), /16 GiB/u);
    } finally {
      await handle.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("shard selection checks every mapped tensor, includes every shard in the digest and rejects traversal", async () => {
  const root = await mkdtemp(join(tmpdir(), "wsp-shards-"));
  try {
    const path = join(root, "a.safetensors");
    for (const key of ["a", "b"]) {
      const h = Buffer.from(JSON.stringify({ [key]: { dtype: "F32", shape: [2, 64], data_offsets: [0, 512] } }));
      const prefix = Buffer.alloc(8);
      prefix.writeBigUInt64LE(BigInt(h.length));
      await writeFile(join(root, key + ".safetensors"), Buffer.concat([prefix, h, Buffer.alloc(512)]));
    }
    const index = join(root, "model.safetensors.index.json");
    const writeMap = (b: string) => writeFile(index, JSON.stringify({ weight_map: { a: "a.safetensors", b } }));
    await writeMap("b.safetensors");
    const names: string[] = [];
    const before = await visitSafetensors(path, async (e) => { names.push(e.name); });
    assert.deepEqual(names, ["a", "b"]);
    const run = await runWspKldQuantizeSession({
      checkpointPath: path, workspacePath: root, targetBpw: 4.5, stepCap: 1, calibrationSet: "text-general",
    });
    assert.equal(run.receipt.source.tensorCount, 2);
    assert.equal(run.receipt.source.sha256, before.sha256);
    assert.equal((await verifyWspKldReceipt(run.receiptPath!)).ok, true);
    const second = join(root, "b.safetensors");
    const changed = await readFile(second);
    changed[changed.length - 1] = 1;
    await writeFile(second, changed);
    assert.notEqual((await visitSafetensors(second, async () => {})).sha256, before.sha256);
    await writeMap("../b.safetensors");
    await assert.rejects(visitSafetensors(path, async () => {}), /shard name/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
