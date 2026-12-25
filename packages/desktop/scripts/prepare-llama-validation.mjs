// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { createHash } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { applyExactPatch } from "./prepare-orvlet-engine-swift.mjs";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
export const LLAMA_VALIDATION_REVISION = "e50c254a22c590c9d2a60db86690d48d42497e2b";
export async function llamaValidationPatch(packageDir) {
  const directory = join(packageDir, "patches");
  const manifest = JSON.parse(await readFile(join(directory, "llama-cpp-bounded-validation-row2760.json"), "utf8"));
  if (manifest.revision !== LLAMA_VALIDATION_REVISION || manifest.file !== "src/llama-model-loader.cpp" || manifest.patch !== "llama-cpp-bounded-validation-row2760.patch") throw new Error("Unknown llama validation patch identity");
  const patch = await readFile(join(directory, manifest.patch), "utf8");
  if (hash(patch) !== manifest.patchSha256) throw new Error("llama validation patch checksum mismatch");
  return { manifest, patch, stamp: `${LLAMA_VALIDATION_REVISION}/static-metal-jinja-mtmd-rpc-v4-pathmap-validation-${manifest.patchSha256}` };
}
export function patchLlamaValidation(bytes, { manifest, patch }) {
  if (hash(bytes) === manifest.afterSha256) return bytes;
  // Upgrade only the exact earlier two-line scheduling postimage, then verify its original hash.
  if (hash(bytes) === manifest.previousSha256) bytes = Buffer.from(bytes.toString("utf8").replaceAll("std::launch::deferred", "std::launch::async"));
  if (hash(bytes) !== manifest.beforeSha256) throw new Error("Unknown llama loader bytes; source preserved");
  const result = Buffer.from(applyExactPatch(bytes.toString("utf8"), patch));
  if (hash(result) !== manifest.afterSha256) throw new Error("llama validation postimage mismatch");
  return result;
}
export async function prepareLlamaValidation(packageDir, source, { verifyOnly = false } = {}) {
  const configuration = await llamaValidationPatch(packageDir);
  const target = join(source, configuration.manifest.file);
  if (await realpath(target) !== resolve(target)) throw new Error("llama loader must not use a linked source path");
  const bytes = await readFile(target), result = patchLlamaValidation(bytes, configuration);
  if (!bytes.equals(result)) {
    if (verifyOnly) throw new Error("Build the pinned llama libraries with build-orvlet-engine.mjs --llama-only before Swift execution");
    await writeFile(target, result);
  }
  return configuration.stamp;
}
