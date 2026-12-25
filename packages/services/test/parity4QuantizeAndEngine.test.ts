// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOrvletEngineSettingsOperations } from "../src/model-provider/orvletEngineSettingsOperations.js";
import type { OrvletEnginePort } from "../src/model-provider/orvletEnginePort.js";
import { runWspKldQuantizeSession, verifyWspKldReceipt } from "../src/weight-space/wspKldQuantizeService.js";

function makeFloat32Tensor(rows: number, cols: number, seed: number): Buffer {
  const buf = Buffer.alloc(rows * cols * 4);
  let state = seed >>> 0;
  for (let i = 0; i < rows * cols; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const value = ((state / 4294967296) * 2 - 1) * 0.25;
    buf.writeFloatLE(value, i * 4);
  }
  return buf;
}

function buildTestSafetensors(): Buffer {
  const specs = [
    { name: "model.embed_tokens.weight", shape: [8, 64], data: makeFloat32Tensor(8, 64, 11) },
    { name: "model.layers.0.self_attn.q_proj.weight", shape: [8, 64], data: makeFloat32Tensor(8, 64, 22) },
    { name: "model.norm.weight", shape: [64], data: makeFloat32Tensor(1, 64, 33) },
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

test("unloadOrvletEngineModel forwards targeted modelId vs undefined unload-all", async () => {
  const unloadCalls: Array<string | undefined> = [];
  const fakePort = {
    async unload(model?: string) {
      unloadCalls.push(model);
      return { process: "running" as const, desired: "running" as const, generation: 1 };
    },
  } as unknown as OrvletEnginePort;

  const ops = createOrvletEngineSettingsOperations(fakePort);
  await ops.unloadOrvletEngineModel("slot-a");
  await ops.unloadOrvletEngineModel();

  assert.deepEqual(unloadCalls, ["slot-a", undefined]);
});

test("WSP-KLD receipt carries signed offline calibration-projection evaluator provenance", async () => {
  const dir = await mkdtemp(join(tmpdir(), "parity4-wsp-kld-"));
  try {
    const checkpointPath = join(dir, "tiny.safetensors");
    const workspacePath = join(dir, "workspace");
    await writeFile(checkpointPath, buildTestSafetensors());

    const result = await runWspKldQuantizeSession({
      checkpointPath,
      workspacePath,
      targetBpw: 4.5,
      stepCap: 4,
      calibrationSet: "text-code-mixed",
      rebalanceEnabled: true,
    });

    assert.equal(result.receipt.evaluator?.kind, "offline-calibration-projection");
    assert.match(result.receipt.evaluator?.label ?? "", /surrogate KLD/iu);
    assert.match(result.receipt.evaluator?.note ?? "", /no model forward pass/iu);
    assert.ok(result.receiptPath);

    const verification = await verifyWspKldReceipt(result.receiptPath);
    assert.equal(verification.ok, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
