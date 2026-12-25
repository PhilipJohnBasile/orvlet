// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { applyExactPatch } from "../packages/desktop/scripts/prepare-orvlet-engine-swift.mjs";

const engine = new URL("../packages/desktop/native/orvlet-engine/", import.meta.url);
const sources = JSON.parse(await readFile(new URL("../third-party/orvlet-engine/sources.json", import.meta.url), "utf8"));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function verifyPatch(context, identity, declaration) {
  const manifest = JSON.parse(await readFile(new URL(declaration.manifest, engine), "utf8"));
  assert.equal(`patches/${manifest.patch}`, declaration.file);
  const checkoutFile = new URL(`.build/checkouts/${identity}/${manifest.file}`, engine);
  let source;
  try { source = await readFile(checkoutFile); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    context.skip(`Pinned ${identity} checkout has not been resolved on this host.`);
    return;
  }
  if (hash(source) === manifest.afterSha256) return;

  const sourceHash = hash(source);
  // As prepare-orvlet-engine-swift.mjs does: an upgrade entry for this exact hash (including the
  // pristine one, for a chain such as rows 1116 + 1550) wins over the manifest's single patch.
  const upgrade = manifest.upgrades?.find((entry) => entry.beforeSha256 === sourceHash);
  if (!upgrade && sourceHash === manifest.beforeSha256) {
    const patch = await readFile(new URL(`patches/${manifest.patch}`, engine), "utf8");
    assert.equal(hash(applyExactPatch(source.toString("utf8"), patch)), manifest.afterSha256);
    return;
  }
  assert.ok(upgrade, `Only manifest-listed ${identity} hashes may be upgraded`);
  const steps = upgrade.patches ?? [{ patch: upgrade.patch, afterSha256: manifest.afterSha256 }];
  let patched = source.toString("utf8");
  for (const step of steps) {
    const patch = await readFile(new URL(`patches/${step.patch}`, engine), "utf8");
    patched = applyExactPatch(patched, patch);
    if (step.afterSha256) assert.equal(hash(patched), step.afterSha256);
  }
  assert.equal(hash(patched), manifest.afterSha256);
}

test("pinned mlx-swift safetensors patch preserves exact hashes and mmap fallback boundaries", async (context) => {
  const component = sources.components.find((candidate) => candidate.id === "mlx-swift");
  const declaration = component.localPatches.find((entry) => entry.manifest === "patches/mlx-swift-memory-mapped-loading.json");
  assert.ok(declaration);
  await verifyPatch(context, "mlx-swift", declaration);
  const patch = await readFile(new URL("patches/mlx-swift-memory-mapped-loading.patch", engine), "utf8");
  assert.match(patch, /PROT_READ \| PROT_WRITE,/);
  assert.match(patch, /^\+\s+MAP_PRIVATE,$/m);
  assert.match(patch, /fclonefileat\(/);
  assert.match(patch, /aligned_length > max_buffer_length/);
  assert.match(patch, /allocator::make_buffer\(/);
  assert.match(patch, /to_stream\(s, Device::cpu\)/);
  assert.match(patch, /stream\.device == Device::gpu/);
  assert.match(patch, /catch \(const MMapUnavailable&\)/);
});

test("pinned mlx-swift-lm Load.swift chain requests the GPU stream and opens each file once (rows 1116, 1550) and skips streamed banks (row 1547)", async (context) => {
  const component = sources.components.find((candidate) => candidate.id === "mlx-swift-lm");
  const declaration = component.localPatches.find((entry) => entry.manifest === "patches/mlx-swift-lm-gpu-weight-stream-v153-row-1116.json");
  assert.ok(declaration);
  await verifyPatch(context, "mlx-swift-lm", declaration);
  const manifest = JSON.parse(await readFile(new URL(declaration.manifest, engine), "utf8"));
  const fromPristine = manifest.upgrades.find((entry) => entry.beforeSha256 === manifest.beforeSha256);
  assert.deepEqual(fromPristine.patches.map((step) => step.patch),
    ["mlx-swift-lm-gpu-weight-stream-v153-row-1116.patch", "mlx-swift-lm-load-each-file-once-row-1550.patch",
      "mlx-swift-lm-skip-streamed-banks-row-1547.patch"]);
  const fromRow1116 = manifest.upgrades.find((entry) => entry.beforeSha256 === fromPristine.patches[0].afterSha256);
  assert.deepEqual(fromRow1116.patches.map((step) => step.patch),
    ["mlx-swift-lm-load-each-file-once-row-1550.patch", "mlx-swift-lm-skip-streamed-banks-row-1547.patch"]);
  const fromRow1550 = manifest.upgrades.find((entry) => entry.beforeSha256 === fromPristine.patches[1].afterSha256);
  assert.deepEqual(fromRow1550.patches.map((step) => step.patch), ["mlx-swift-lm-skip-streamed-banks-row-1547.patch"]);
  assert.equal(fromPristine.patches.at(-1).afterSha256, manifest.afterSha256);
  const patch = await readFile(new URL("patches/mlx-swift-lm-load-each-file-once-row-1550.patch", engine), "utf8");
  // The file is opened once, outside the per-work-item loop, on the GPU stream; a materialized
  // (memory-mapped) load is shared, and only a lazy buffered load is reopened per work item.
  assert.match(patch, /^\+\s+let load = try loadArraysAndMetadata\(url: urls\[file\], stream: \.gpu\)$/m);
  assert.match(patch, /^\+\s+if orvletMaterialized\(load\.0\) \{ opened\.store\(file: file, load\) \}$/m);
  assert.match(patch, /^\+\s+\?\? loadArraysAndMetadata\(url: item\.url, stream: \.gpu\)$/m);
  assert.match(patch, /_mlx_array_is_available\(&available, array\.ctx\)/);
  assert.match(patch, /^\+public let orvletSingleLoadPerFileRevision = 1$/m);
  // Row 1547: a streaming load's routed banks are dropped as each file opens and replaced by
  // copy-free broadcast placeholders of the same shape, so the mapped banks never all coexist.
  const skip = await readFile(new URL("patches/mlx-swift-lm-skip-streamed-banks-row-1547.patch", engine), "utf8");
  assert.match(skip, /^\+\s+if let skip \{ load\.0 = skipped\.drop\(load\.0, skip: skip\) \}$/m);
  assert.match(skip, /^\+\s+broadcast\(MLXArray\.zeros\(\[1\], dtype: entry\.1\), to: entry\.0\)$/m);
  assert.match(skip, /OrvletSkippedWeights\.predicate\(for: modelDirectory\)/);
  assert.match(skip, /^\+public let orvletSkippedWeightsRevision = 1$/m);
});

test("pinned mlx-swift-lm patch composes prepared logits with generic token iterators", async (context) => {
  const component = sources.components.find((candidate) => candidate.id === "mlx-swift-lm");
  const declaration = component.localPatches.find((entry) => entry.manifest === "patches/mlx-swift-lm-speculative-iterator-v153.json");
  assert.ok(declaration);
  await verifyPatch(context, "mlx-swift-lm", declaration);
  const manifest = JSON.parse(await readFile(new URL(declaration.manifest, engine), "utf8"));
  // Since the mlx-swift-lm 3.32.3 pin (f38406bce) this one patch takes the pristine Evaluate.swift
  // straight to the prepared-logits + generic-iterator state. The old upgrade chain started from
  // ee673d6a-era patched hashes (prepared-logits v1/v2, 3a9398...) that a 3b339ad6 checkout cannot
  // contain, so the manifest lists no upgrades and the pinned revision is the current one.
  assert.equal(manifest.revision, component.version);
  assert.equal(manifest.upgrades, undefined);
  const patch = await readFile(new URL(`patches/${manifest.patch}`, engine), "utf8");
  // Prepared logits: the marker, the prepared rows held for the first round, and the main model's
  // prepared row joined to the first verify forward instead of re-running the last prompt token.
  assert.match(patch, /^\+\s+public static let orvletPreparedLogitsRevision = 2$/m);
  assert.match(patch, /^\+\s+private var preparedMainLogits: MLXArray\?$/m);
  assert.match(patch, /^\+\s+let verifyTokens = preparedMainLogits == nil \? \[y\.tokens\] \+ draftTokens : draftTokens$/m);
  assert.match(patch, /^\+\s+mainLogits = concatenated\(\[prepared, mainResult\.logits\], axis: 1\)$/m);
  // Generic token iterators: generateTokenTask accepts any TokenIteratorProtocol.
  assert.match(patch, /^\+public func generateTokenTask<TOKEN: TokenIteratorProtocol>\($/m);
  assert.match(patch, /^\+\s+iterator: consuming TOKEN,$/m);
});
