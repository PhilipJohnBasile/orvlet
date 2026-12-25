// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Service tests for CRANE Nullspace Merge & WSP Ed25519 receipt verification (AX-6, arXiv:2605.14084).
// Run with: pnpm exec tsx --test packages/services/test/craneNullspaceMerge.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseSafetensorsIndex, readWeightValue } from "@orvlet/shared/weight-space";
import {
  buildOfflineCraneEnv,
  CraneNullspaceMergeError,
  runCraneNullspaceMerge,
  verifyCraneNullspaceReceipt,
} from "../src/weight-space/craneNullspaceMerge.js";

function buildFloat32Safetensors(specs: ReadonlyArray<{ name: string; shape: number[]; values: Float32Array }>): Buffer {
  const header: Record<string, unknown> = { __metadata__: { format: "pt" } };
  const payloads: Buffer[] = [];
  let offset = 0;
  for (const spec of specs) {
    const buf = Buffer.allocUnsafe(spec.values.length * 4);
    for (let i = 0; i < spec.values.length; i += 1) buf.writeFloatLE(spec.values[i]!, i * 4);
    header[spec.name] = { dtype: "F32", shape: spec.shape, data_offsets: [offset, offset + buf.byteLength] };
    offset += buf.byteLength;
    payloads.push(buf);
  }
  const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
  const prefix = Buffer.alloc(8);
  prefix.writeBigUInt64LE(BigInt(headerBytes.byteLength));
  return Buffer.concat([prefix, headerBytes, ...payloads]);
}

function readTensorFloat32(bytes: Uint8Array, name: string): number[] {
  const index = parseSafetensorsIndex(bytes);
  const entry = index.tensors.get(name);
  assert.ok(entry, `Missing tensor ${name}`);
  const count = (entry.dataEnd - entry.dataStart) / 4;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: count }, (_, i) => readWeightValue(view, index.dataStart + entry.dataStart + i * 4, "F32"));
}

test("AX-6 CRANE nullspace merge preserves format subspace, transfers reasoning, preserves 1-D norms, and signs verifiable Ed25519 receipt", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-crane-ts-"));
  try {
    const modelsDir = join(root, "models");
    const workspaceDir = join(root, "workspace");
    await Promise.all([mkdir(modelsDir, { recursive: true }), mkdir(workspaceDir, { recursive: true })]);

    const rows = 4;
    const cols = 8;
    // Format basis: standard basis e_0, e_1; Reasoning basis: e_2, e_3.
    const vFormat = [
      [1, 0],
      [0, 1],
      [0, 0],
      [0, 0],
      [0, 0],
      [0, 0],
      [0, 0],
      [0, 0],
    ];
    const wInst = new Float32Array(rows * cols);
    const wThink = new Float32Array(rows * cols);
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        const base = ((r + 1) * 0.1) - ((c + 1) * 0.02);
        wInst[r * cols + c] = base;
        // Inject huge shift on format columns (0, 1) and clean reasoning shift on columns (2, 3).
        const fmtShift = c < 2 ? 2.5 * (r + 1) : 0;
        const rsnShift = c === 2 || c === 3 ? 0.8 * (r + 1) : 0;
        wThink[r * cols + c] = base + fmtShift + rsnShift;
      }
    }

    const normInst = Float32Array.from([1, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7]);
    const normThink = Float32Array.from([9, 9, 9, 9, 9, 9, 9, 9]);
    const embedInst = Float32Array.from(Array.from({ length: 16 }, (_, i) => i * 0.05));
    const embedThink = Float32Array.from(Array.from({ length: 16 }, (_, i) => i * 0.05 + 3.0));

    const instructPath = join(modelsDir, "instruct.safetensors");
    const thinkingPath = join(modelsDir, "thinking.safetensors");
    const outputPath = join(modelsDir, "merged.safetensors");

    const instructBytes = buildFloat32Safetensors([
      { name: "model.embed_tokens.weight", shape: [2, 8], values: embedInst },
      { name: "model.layers.0.mlp.up_proj.weight", shape: [rows, cols], values: wInst },
      { name: "model.norm.weight", shape: [8], values: normInst },
    ]);
    await writeFile(instructPath, instructBytes);
    await writeFile(
      thinkingPath,
      buildFloat32Safetensors([
        { name: "model.embed_tokens.weight", shape: [2, 8], values: embedThink },
        { name: "model.layers.0.mlp.up_proj.weight", shape: [rows, cols], values: wThink },
        { name: "model.norm.weight", shape: [8], values: normThink },
      ]),
    );

    const res = await runCraneNullspaceMerge({
      instructPath,
      thinkingPath,
      outputPath,
      workspacePath: workspaceDir,
      calibration: {
        global: { side: "right", basisMatrix: vFormat, singularValues: [10, 8], topK: 2 },
      },
      magnitudePercentile: 0,
      taylorThreshold: 0,
      topK: 2,
      now: () => new Date("2026-11-23T12:00:00.000Z"),
    });

    assert.ok(res.receiptPath, "workspace run emits signed WSP diff receipt");
    assert.equal(res.receipt.kind, "crane-nullspace-merge");
    assert.equal(res.receipt.summary.mergedTensorCount, 1);
    assert.equal(res.receipt.summary.preservedTensorCount, 2);
    assert.ok(res.receipt.summary.peakRssBytes > 0);
    assert.equal(res.receipt.signature?.algorithm, "ed25519");

    // Verify merged weights on disk.
    const mergedBytes = await readFile(outputPath);
    const mergedNorm = readTensorFloat32(mergedBytes, "model.norm.weight");
    const mergedEmbed = readTensorFloat32(mergedBytes, "model.embed_tokens.weight");
    assert.deepEqual(mergedNorm, Array.from(normInst), "1-D norm must remain verbatim");
    assert.deepEqual(mergedEmbed, Array.from(embedInst), "embedding tensor must remain verbatim");

    const mergedProj = readTensorFloat32(mergedBytes, "model.layers.0.mlp.up_proj.weight");
    for (let r = 0; r < rows; r += 1) {
      // Columns 0 & 1 are protected format directions -> delta ~ 0.
      for (const c of [0, 1]) {
        const delta = Math.abs(mergedProj[r * cols + c]! - wInst[r * cols + c]!);
        assert.ok(delta < 1e-4, `format column ${c} row ${r} leaked delta ${delta}`);
      }
      // Columns 2 & 3 are orthogonal reasoning directions -> full shift transfers cleanly!
      for (const c of [2, 3]) {
        const delta = mergedProj[r * cols + c]! - wInst[r * cols + c]!;
        assert.ok(Math.abs(delta - 0.8 * (r + 1)) < 1e-4, `reasoning column ${c} row ${r} got delta ${delta}`);
      }
    }

    // Source file remains untouched.
    assert.equal(Buffer.compare(await readFile(instructPath), instructBytes), 0);

    // Offline Ed25519 receipt verification & tamper detection.
    const verified = await verifyCraneNullspaceReceipt(res.receiptPath!);
    assert.equal(verified.ok, true, verified.error);
    assert.equal(verified.receiptHash, res.receipt.receiptHash);

    const tampered = JSON.parse(await readFile(res.receiptPath!, "utf8")) as Record<string, unknown>;
    (tampered.summary as Record<string, unknown>).l2Delta = 999.0;
    await writeFile(res.receiptPath!, JSON.stringify(tampered, null, 2));
    const tamperVerdict = await verifyCraneNullspaceReceipt(res.receiptPath!);
    assert.equal(tamperVerdict.ok, false);
    assert.match(tamperVerdict.error ?? "", /SHA-256/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("AX-6 CRANE refuses symlinks, strips proxies, and extracts deterministic SVD basis from calibration activations", async () => {
  const cleanEnv = buildOfflineCraneEnv({
    PATH: "/usr/bin",
    HTTP_PROXY: "http://proxy:8080",
    HTTPS_PROXY: "https://proxy:8443",
    ALL_PROXY: "socks5://proxy:1080",
    NO_PROXY: "*",
    NODE_OPTIONS: "--require /bad.js",
  });
  assert.equal(cleanEnv.HF_HUB_OFFLINE, "1");
  assert.equal(cleanEnv.TRANSFORMERS_OFFLINE, "1");
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "NODE_OPTIONS"]) {
    assert.equal(cleanEnv[key], undefined);
  }

  const root = await mkdtemp(join(tmpdir(), "orvlet-crane-cal-"));
  try {
    const instPath = join(root, "inst.safetensors");
    const thinkPath = join(root, "think.safetensors");
    const outPath = join(root, "out.safetensors");
    const symPath = join(root, "sym.safetensors");

    const wInst = new Float32Array(2 * 6).fill(0.1);
    const wThink = Float32Array.from([
      2.1, 0.1, 0.9, 0.1, 0.1, 0.1,
      3.1, 0.1, 1.1, 0.1, 0.1, 0.1,
    ]);
    await writeFile(instPath, buildFloat32Safetensors([{ name: "layer.weight", shape: [2, 6], values: wInst }]));
    await writeFile(thinkPath, buildFloat32Safetensors([{ name: "layer.weight", shape: [2, 6], values: wThink }]));
    await symlink(instPath, symPath);

    await assert.rejects(
      () => runCraneNullspaceMerge({ instructPath: symPath, thinkingPath: thinkPath, outputPath: outPath }),
      (err: unknown) => err instanceof CraneNullspaceMergeError && /symlink-refused/u.test(err.message),
    );

    // Activations concentrated exclusively along column 0 -> SVD finds e_0 as format-critical!
    const activations = Array.from({ length: 12 }, (_, i) => [10 + i, 0, 0, 0, 0, 0]);
    const res = await runCraneNullspaceMerge({
      instructPath: instPath,
      thinkingPath: thinkPath,
      outputPath: outPath,
      calibration: { tensors: { "layer.weight": { activations, side: "right", topK: 1 } } },
      topK: 1,
    });
    assert.equal(res.receipt.tensors[0]?.protectedRank, 1);
    const merged = readTensorFloat32(await readFile(outPath), "layer.weight");
    assert.ok(Math.abs(merged[0]! - 0.1) < 1e-4, "column 0 suppressed by activation-SVD nullspace");
    assert.ok(Math.abs(merged[2]! - 0.9) < 1e-4, "orthogonal column 2 edit preserved");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
