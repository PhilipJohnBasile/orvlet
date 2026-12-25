// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  defaultRuntimeIdentityPaths,
  patchSetDigest,
  verifyRuntimeIdentity,
} from "../packages/desktop/scripts/orvlet-engine-runtime-identity.mjs";

const engine = fileURLToPath(new URL("../packages/desktop/native/orvlet-engine/", import.meta.url));
const OLD_TOKENIZERS = "c21fdcde390313a6d98d8e33a346f2c3486c3ab0";
const NEW_TOKENIZERS = "1111111111111111111111111111111111111111";

/** A disposable copy of exactly the files the checker reads. */
async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-runtime-identity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageDirectory = join(root, "engine");
  await mkdir(join(packageDirectory, "Sources", "OrvletEngine"), { recursive: true });
  for (const name of ["Package.swift", "Package.resolved", "embedding-runtime-identity.json"]) {
    await cp(join(engine, name), join(packageDirectory, name));
  }
  await cp(join(engine, "Sources/OrvletEngine/NativeEmbeddingRuntime.swift"), join(packageDirectory, "Sources/OrvletEngine/NativeEmbeddingRuntime.swift"));
  await cp(join(engine, "patches"), join(packageDirectory, "patches"), { recursive: true });
  const sourcesPath = join(root, "sources.json");
  await cp(defaultRuntimeIdentityPaths.sourcesPath, sourcesPath);
  const paths = { packageDirectory, sourcesPath };
  const edit = async (file: string, change: (text: string) => string) => {
    const path = file === "sources.json" ? sourcesPath : join(packageDirectory, file);
    await writeFile(path, change(await readFile(path, "utf8")));
  };
  return { paths, edit, packageDirectory, sourcesPath };
}

test("the repository's Swift constant, Package.swift, Package.resolved, sources.json and patch set agree", async () => {
  const receipt = await verifyRuntimeIdentity();
  const review = JSON.parse(await readFile(join(engine, "embedding-runtime-identity.json"), "utf8")) as {
    boundPatchSetSha256: string;
    reviewedPatchSets: { sha256: string; embeddingNumerics: string; reason: string }[];
  };
  // The current patch set is either the bound one or a reviewed no-embedding-numerics-change entry.
  if (receipt.patchSet.sha256 === review.boundPatchSetSha256) {
    assert.equal(receipt.patchSet.binding, "bound");
  } else {
    assert.equal(receipt.patchSet.binding, "reviewed-unchanged");
    const entry = review.reviewedPatchSets.find((value) => value.sha256 === receipt.patchSet.sha256);
    assert.equal(entry?.embeddingNumerics, "unchanged");
    assert.ok(entry?.reason.trim());
  }
  assert.match(receipt.runtime.mlx, /^mlx-swift-0\.32\.4@[0-9a-f]{40}\/lm-[0-9a-f]{40}\/tokenizers-1\.3\.4@[0-9a-f]{40}$/u);
  // The stale mlx-swift-lm revisions (the one the MLX sentence encoders used to report, and the
  // 0.31.6-era pin before the 0.32.3 bump) are gone.
  assert.ok(!receipt.runtime.mlx.includes("604fae710a4e3324346fc59e3845952350acd4b7"));
  assert.ok(!receipt.runtime.mlx.includes("/lm-ee673d6a"));
});

test("a tokenizer revision changed in one place only is rejected", async (t) => {
  const { paths, edit } = await fixture(t);
  await edit("Package.resolved", (text) => text.replace(OLD_TOKENIZERS, NEW_TOKENIZERS));
  await assert.rejects(verifyRuntimeIdentity(paths), /Package\.resolved pins swift-transformers at 1{40}/u);
});

test("a consistent tokenizer revision bump yields a new identity, so old vectors no longer match", async (t) => {
  const before = await verifyRuntimeIdentity();
  const { paths, edit } = await fixture(t);
  for (const file of ["Package.resolved", "sources.json", "Sources/OrvletEngine/NativeEmbeddingRuntime.swift", "embedding-runtime-identity.json"]) {
    await edit(file, (text) => text.replaceAll(OLD_TOKENIZERS, NEW_TOKENIZERS));
  }
  const after = await verifyRuntimeIdentity(paths);
  assert.notEqual(after.runtime.mlx, before.runtime.mlx);
  assert.notEqual(after.runtime.coreML, before.runtime.coreML);
  assert.equal(after.dependencies["swift-transformers"].revision, NEW_TOKENIZERS);
});

test("a Package.swift pin or a sources.json record that disagrees is rejected", async (t) => {
  const first = await fixture(t);
  await first.edit("Package.swift", (text) => text.replace('swift-transformers", exact: "1.3.4"', 'swift-transformers", exact: "1.3.5"'));
  await assert.rejects(verifyRuntimeIdentity(first.paths), /Package\.swift does not pin swift-transformers/u);
  const second = await fixture(t);
  await second.edit("sources.json", (text) => text.replace(`swift-transformers @ ${OLD_TOKENIZERS}`, `swift-transformers @ ${NEW_TOKENIZERS}`));
  await assert.rejects(verifyRuntimeIdentity(second.paths), /sources\.json does not record swift-transformers/u);
});

test("corrupt or stale manifests are rejected with the file named", async (t) => {
  const resolved = await fixture(t);
  await resolved.edit("Package.resolved", (text) => text.slice(0, 40));
  await assert.rejects(verifyRuntimeIdentity(resolved.paths), /Package\.resolved is not valid JSON/u);
  const review = await fixture(t);
  await review.edit("embedding-runtime-identity.json", () => "{");
  await assert.rejects(verifyRuntimeIdentity(review.paths), /embedding-runtime-identity\.json is not valid JSON/u);
  const staleRuntime = await fixture(t);
  await staleRuntime.edit("embedding-runtime-identity.json", (text) => text.replace("/lm-3b339ad6", "/lm-ee673d6a"));
  await assert.rejects(verifyRuntimeIdentity(staleRuntime.paths), /current NativeEmbeddingRuntime\.mlx string/u);
  const swift = await fixture(t);
  await swift.edit("Sources/OrvletEngine/NativeEmbeddingRuntime.swift", (text) => text.replace(/static let mlxSwiftLMRevision = "[0-9a-f]+"/u, 'static let mlxSwiftLMRevision = "main"'));
  await assert.rejects(verifyRuntimeIdentity(swift.paths), /mlxSwiftLMRevision is missing or invalid/u);
});

test("a changed MLX patch set fails until the constant is rebound or a reviewed no-numerics-change entry names it", async (t) => {
  const { paths, edit, packageDirectory, sourcesPath } = await fixture(t);
  await edit("patches/mlx-swift-quantized-kernel-parity-rows-1120-1280.json", (text) => text.replace("{", '{"note":"changed",'));
  await assert.rejects(verifyRuntimeIdentity(paths), /local MLX patch set changed/u);
  const { sha256 } = await patchSetDigest(JSON.parse(await readFile(sourcesPath, "utf8")), packageDirectory);
  // An entry that admits a numerics change, or gives no reason, is not a review.
  await edit("embedding-runtime-identity.json", (text) => {
    const value = JSON.parse(text);
    value.reviewedPatchSets.push({ sha256, embeddingNumerics: "changed", reason: "kernel routing" }, { sha256, embeddingNumerics: "unchanged", reason: " " });
    return JSON.stringify(value);
  });
  await assert.rejects(verifyRuntimeIdentity(paths), /local MLX patch set changed/u);
  await edit("embedding-runtime-identity.json", (text) => {
    const value = JSON.parse(text);
    value.reviewedPatchSets = [{ sha256, embeddingNumerics: "unchanged", reason: "Quantized kernel route guard; a test-only manifest edit." }];
    return JSON.stringify(value);
  });
  const reviewed = await verifyRuntimeIdentity(paths);
  assert.equal(reviewed.patchSet.binding, "reviewed-unchanged");
  assert.equal(reviewed.patchSet.sha256, sha256);
  // Rebinding (with the constant bumped) is the other accepted path.
  await edit("embedding-runtime-identity.json", (text) => {
    const value = JSON.parse(text);
    value.boundPatchSetSha256 = sha256;
    value.reviewedPatchSets = [];
    return JSON.stringify(value);
  });
  assert.equal((await verifyRuntimeIdentity(paths)).patchSet.binding, "bound");
});

test("a declared patch manifest that is missing is rejected", async (t) => {
  const { paths, packageDirectory } = await fixture(t);
  await rm(join(packageDirectory, "patches/mlx-swift-memory-mapped-loading.json"));
  await assert.rejects(verifyRuntimeIdentity(paths), /Missing local patch manifest: patches\/mlx-swift-memory-mapped-loading\.json/u);
});
