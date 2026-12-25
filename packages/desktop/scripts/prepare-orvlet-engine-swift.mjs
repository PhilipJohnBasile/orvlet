// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { createHash, randomUUID } from "node:crypto";
import { access, lstat, readdir, readFile, realpath, writeFile, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "../../../scripts/spawn-command.mjs";

export const enginePackageDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../native/orvlet-engine");

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Exact unified hunks only. Never fuzz or apply a patch to an unknown dependency revision. */
export function applyExactPatch(source, patch) {
  const lines = source.split(/(?<=\n)/);
  const result = [];
  let position = 0;
  const chunks = patch.split(/(?=^@@ )/m).slice(1);
  if (chunks.length === 0) throw new Error("The pinned MLX patch has no hunks.");
  for (const chunk of chunks) {
    const [header, ...body] = chunk.split(/(?<=\n)/);
    const match = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(header);
    if (!match) throw new Error("Invalid pinned MLX patch header.");
    const start = Number(match[1]) - 1;
    if (start < position) throw new Error("Overlapping pinned MLX patch hunks.");
    result.push(...lines.slice(position, start));
    position = start;
    for (const line of body) {
      if (line === "") continue;
      const operation = line[0];
      const text = line.slice(1);
      if (operation === " " || operation === "-") {
        if (lines[position] !== text) throw new Error("The pinned MLX patch context differs; restore the repository-local checkout.");
        position += 1;
      }
      if (operation === " " || operation === "+") result.push(text);
      else if (operation !== "-") throw new Error("Unsupported pinned MLX patch line.");
    }
  }
  result.push(...lines.slice(position));
  return result.join("");
}

function checkedRelativePath(root, value, label) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\\") || value.startsWith("/")) {
    throw new Error(`Invalid ${label}; preparation preserved the checkout.`);
  }
  const path = resolve(root, value);
  if (path !== root && !path.startsWith(`${root}/`)) throw new Error(`Invalid ${label}; preparation preserved the checkout.`);
  return path;
}

async function readWorkspace(packageDirectory) {
  return JSON.parse(await readFile(join(packageDirectory, ".build/workspace-state.json"), "utf8"));
}

async function checkoutIsPinned(packageDirectory, identity, revision, target) {
  try {
    const workspace = await readWorkspace(packageDirectory);
    const dependency = workspace.object.dependencies.find((entry) => entry.packageRef.identity === identity);
    await access(target);
    return dependency?.state?.checkoutState?.revision === revision;
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  return false;
}

async function readPatchManifest(packageDirectory, identity, entry) {
  if (!/^[a-z0-9-]+$/.test(identity)) throw new Error("Invalid pinned MLX package identity; preparation preserved the checkout.");
  if (!entry || typeof entry.manifest !== "string" || typeof entry.file !== "string") {
    throw new Error(`Invalid local patch declaration for ${identity}; preparation preserved the checkout.`);
  }
  const manifestPath = checkedRelativePath(packageDirectory, entry.manifest, `${identity} patch manifest path`);
  const manifestStat = await lstat(manifestPath);
  if (!manifestStat.isFile() || manifestStat.nlink !== 1 || (await realpath(manifestPath)) !== manifestPath) {
    throw new Error(`MLX patch manifest for ${identity} must be a regular repository file without symlink redirection.`);
  }
  const manifestBytes = await readFile(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  if (`patches/${manifest.patch}` !== entry.file || !/^[0-9a-f]{40}$/.test(manifest.revision ?? "") ||
      !/^[0-9a-f]{64}$/.test(manifest.beforeSha256 ?? "") || !/^[0-9a-f]{64}$/.test(manifest.afterSha256 ?? "") ||
      typeof manifest.patch !== "string") {
    throw new Error(`Invalid pinned patch manifest for ${identity}; preparation preserved the checkout.`);
  }
  return manifest;
}

async function preparePatch(packageDirectory, identity, entry, manifest, lock) {
  const pin = lock.pins.find((candidate) => candidate.identity === identity);
  if (pin?.state?.revision !== manifest.revision) {
    throw new Error(`MLX patch revision for ${identity} differs from Package.resolved; review the patch before building.`);
  }
  const checkout = join(packageDirectory, ".build/checkouts", identity);
  const target = checkedRelativePath(checkout, manifest.file, `${identity} patch target`);
  if (!await checkoutIsPinned(packageDirectory, identity, manifest.revision, target)) {
    throw new Error(`Pinned ${identity} checkout is unresolved; resolve Swift dependencies before applying local patches.`);
  }
  if ((await realpath(target)) !== target || (await realpath(checkout)) !== checkout ||
      !(await lstat(target)).isFile() || (await lstat(target)).nlink !== 1) {
    throw new Error(`${identity} patch target must be a regular repository-local checkout file without symlink redirection.`);
  }
  const bytes = await readFile(target);
  const beforeHash = digest(bytes);
  if (beforeHash === manifest.afterSha256) return false;
  const upgrade = manifest.upgrades?.find((candidate) => candidate.beforeSha256 === beforeHash);
  if (beforeHash !== manifest.beforeSha256 && !upgrade) {
    throw new Error(`Unknown ${identity} source hash; preparation preserved it unchanged. Restore the pinned repository-local checkout before retrying.`);
  }
  const patchSteps = upgrade?.patches ?? [{ patch: upgrade?.patch ?? manifest.patch, afterSha256: manifest.afterSha256 }];
  if (!Array.isArray(patchSteps) || patchSteps.length === 0) {
    throw new Error(`Invalid ${identity} patch upgrade chain; preparation preserved the checkout.`);
  }
  let patched = bytes.toString("utf8");
  for (const step of patchSteps) {
    if (typeof step.patch !== "string" ||
        (step.afterSha256 !== undefined && !/^[0-9a-f]{64}$/.test(step.afterSha256))) {
      throw new Error(`Invalid ${identity} patch upgrade step; preparation preserved the checkout.`);
    }
    const patchPath = checkedRelativePath(join(packageDirectory, "patches"), step.patch, `${identity} patch path`);
    if (!(await lstat(patchPath)).isFile() || (await lstat(patchPath)).nlink !== 1 || (await realpath(patchPath)) !== patchPath) {
      throw new Error(`${identity} patch must be a regular repository file without symlink redirection.`);
    }
    const patch = await readFile(patchPath, "utf8");
    patched = applyExactPatch(patched, patch);
    if (step.afterSha256 && digest(patched) !== step.afterSha256) {
      throw new Error(`${identity} patch upgrade step output hash differs; no source was changed.`);
    }
  }
  if (digest(patched) !== manifest.afterSha256) throw new Error(`${identity} patch output hash differs; no source was changed.`);
  const mode = (await lstat(target)).mode & 0o777;
  const temporary = `${target}.orvlet-${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, patched, { flag: "wx", mode });
    await rename(temporary, target);
  } finally {
    await unlink(temporary).catch((error) => { if (error.code !== "ENOENT") throw error; });
  }
  return true;
}

/** Apply exact, hash-verified patches only to this repository's pinned SwiftPM checkouts. */
/**
 * CLabGGUF reads llama.cpp's key/value cell metadata through one shim (lab_kv_cells_read in
 * lab_gguf.cpp, specs/orvlet-engine-gguf-kv-pages-row-1206.md), which compiles against llama.cpp's
 * internal headers. Their exact bytes are pinned: every `src/*.h` of llama.cpp
 * e50c254a22c590c9d2a60db86690d48d42497e2b (21 Nov 2026), hashed in name order. Any other source
 * fails the build. The v1.0.0 -> e50c254a review (2026-11-21): llama_kv_cell_ext byte layout and
 * every method lab_kv_cells_read calls (get_cells/size/get_used/used_max_p1/is_empty/seq_count and
 * llama_kv_cache::has_cell_ext) are unchanged; llama-kv-cells.h adds seq_rm range helper and
 * llama-kv-cache.h adds set_input_relative_pos for Inkling 2.
 */
export const LLAMA_INTERNAL_HEADERS_SHA256 = "08b6e45a8621bafa733a388f3afbf2896e6460c0759ab6069ebcb33ab71228c4";

export async function llamaInternalHeadersDigest(sourceDirectory) {
  const directory = join(sourceDirectory, "src");
  const names = (await readdir(directory)).filter((name) => name.endsWith(".h")).sort();
  const hash = createHash("sha256");
  for (const name of names) {
    hash.update(`${name}\0`);
    hash.update(await readFile(join(directory, name)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export async function verifyLlamaInternalHeaders(sourceDirectory) {
  const actual = await llamaInternalHeadersDigest(sourceDirectory);
  if (actual !== LLAMA_INTERNAL_HEADERS_SHA256) {
    throw new Error(`llama.cpp's internal headers at ${sourceDirectory} differ from the pinned revision (${actual}); the GGUF page pool's cell-metadata shim must be reviewed before building.`);
  }
}

export async function prepareOrvletEngineSwift({ packageDirectory = enginePackageDirectory, resolveDependencies = true, env = process.env } = {}) {
  if (resolve(packageDirectory) !== enginePackageDirectory) throw new Error("MLX preparation is restricted to this repository's engine package.");
  await verifyLlamaInternalHeaders(resolve(packageDirectory, env.ORVLET_ENGINE_LLAMA_SOURCE ?? ".build/llama/source"));
  const sourceManifest = JSON.parse(await readFile(join(enginePackageDirectory, "../../../../third-party/orvlet-engine/sources.json"), "utf8"));
  const patches = sourceManifest.components.flatMap((component) =>
    (component.localPatches ?? []).map((entry) => ({ identity: component.id, entry })));
  if (patches.length === 0) return;
  const lock = JSON.parse(await readFile(join(packageDirectory, "Package.resolved"), "utf8"));

  let unresolved = false;
  for (const patch of patches) {
    const { identity, entry } = patch;
    const manifest = await readPatchManifest(packageDirectory, identity, entry);
    patch.manifest = manifest;
    const target = checkedRelativePath(join(packageDirectory, ".build/checkouts", identity), manifest.file, `${identity} patch target`);
    unresolved ||= !await checkoutIsPinned(packageDirectory, identity, manifest.revision, target);
  }
  if (unresolved) {
    if (!resolveDependencies) throw new Error("Resolve the pinned Swift dependencies before applying the local patches.");
    runCommand("/usr/bin/swift", ["package", "--disable-sandbox", "resolve"], { cwd: packageDirectory, env });
  }
  for (const { identity, entry, manifest } of patches) {
    await preparePatch(packageDirectory, identity, entry, manifest, lock);
  }
}
