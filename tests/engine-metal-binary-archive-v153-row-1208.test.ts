// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { applyExactPatch } from "../packages/desktop/scripts/prepare-orvlet-engine-swift.mjs";

test("pinned MLX Metal archive hunks apply only to the exact locked sources", async (context) => {
  const packageURL = new URL("../packages/desktop/native/orvlet-engine/", import.meta.url);
  const manifest = JSON.parse(await readFile(new URL("patches/mlx-swift-metal-binary-archive-v153-row-1208.json", packageURL), "utf8"));
  const lock = JSON.parse(await readFile(new URL("Package.resolved", packageURL), "utf8"));
  const pin = lock.pins.find((entry: { identity: string }) => entry.identity === "mlx-swift");
  assert.equal(pin?.state?.revision, manifest.revision);
  // The pin is by revision (a tagged commit); a version appears in the lock only for tag-resolved pins.
  if (pin?.state?.version !== undefined) assert.equal(pin.state.version, manifest.version);
  assert.equal(manifest.patches.length, 2);

  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const patchedSources = new Map<string, string>();
  for (const entry of manifest.patches) {
    let source: string;
    try {
      source = await readFile(new URL(`.build/checkouts/mlx-swift/${entry.file}`, packageURL), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      context.skip("Pinned mlx-swift checkout has not been resolved on this host.");
      return;
    }
    if (digest(source) === entry.afterSha256) {
      patchedSources.set(entry.file, source);
      continue;
    }
    const upgrade = entry.upgrades?.find((candidate: { beforeSha256: string }) => candidate.beforeSha256 === digest(source));
    if (!upgrade) assert.equal(digest(source), entry.beforeSha256, `${entry.file} differs from the exact original, upgradable or patched hash`);
    let patched = source;
    for (const step of upgrade?.patches ?? [{ patch: entry.patch }]) {
      patched = applyExactPatch(patched, await readFile(new URL(`patches/${step.patch}`, packageURL), "utf8"));
      if (step.afterSha256) assert.equal(digest(patched), step.afterSha256, `${entry.file} upgrade step hash`);
    }
    assert.equal(digest(patched), entry.afterSha256, `${entry.file} patch output hash`);
    patchedSources.set(entry.file, patched);
  }

  assert.match(manifest.runtimeWarmArchive.cacheDirectory, /^~\/Library\/Caches\//);
  assert.match(manifest.runtimeWarmArchive.key, /architecture.*registry ID.*macOS build/i);
  assert.match(manifest.runtimeWarmArchive.prune, /other macOS builds.*legacy.*exited.*older than one hour/);
  assert.match(manifest.runtimeWarmArchive.fallback, /ordinary MLX pipeline compilation/);
  assert.equal(manifest.runtimeWarmArchive.maxBytes, 2048 * 1024 * 1024);
  assert.equal(manifest.runtimeWarmArchive.minFreeBytesAfterSave, 8 * 1024 * 1024 * 1024);
  assert.match(manifest.runtimeWarmArchive.capReason, /more than 512 MiB/);
  assert.equal(manifest.runtimeWarmArchive.directoryMode, "0700");
  assert.equal(manifest.runtimeWarmArchive.fileMode, "0600");

  const deviceHeader = patchedSources.get("Source/Cmlx/mlx/mlx/backend/metal/device.h");
  const deviceSource = patchedSources.get("Source/Cmlx/mlx/mlx/backend/metal/device.cpp");
  assert.ok(deviceHeader);
  assert.ok(deviceSource);
  assert.match(deviceHeader, /std::uint32_t pipeline_archive_additions_/);
  assert.match(deviceHeader, /pipeline_archive_storage_full_/);
  assert.equal([...deviceHeader.matchAll(/pipeline_archive_storage_full_/g)].length, 1);
  assert.match(deviceSource, /setBinaryArchives\(archives\)/);
  assert.match(deviceSource, /addComputePipelineFunctions\(descriptor, &error\)/);
  assert.match(deviceSource, /max_binary_archive_bytes = 2048ULL \* 1024 \* 1024/);
  assert.match(deviceSource, /min_free_bytes_after_archive_save = 8ULL \* 1024 \* 1024 \* 1024/);
  assert.match(deviceSource, /free_bytes < max_binary_archive_bytes \+ min_free_bytes_after_archive_save/);
  assert.match(deviceSource, /serializeToURL\(url, &error\)/);
  assert.match(deviceSource, /::rename\(temporary_path\.c_str\(\), pipeline_archive_path_\.c_str\(\)\)/);
  // 0.31.6 held raw pipeline pointers; 0.32.3 holds NS::SharedPtr, so the success test is a bool cast.
  assert.match(deviceSource, /archive_fallback = (?:kernel != nullptr|static_cast<bool>\(kernel\))/);
  assert.match(deviceSource, /sysctlbyname\("kern\.osversion"/);
  assert.match(deviceSource, /device_prefix \+ "-" \+ os_build \+ "\.metalarc"/);
  assert.match(deviceSource, /prune_binary_archive_directory\(directory, device_prefix, archive_name\)/);
  assert.match(deviceSource, /::kill\(static_cast<pid_t>\(pid\), 0\) != 0 &&\s+errno == ESRCH/);
  assert.match(deviceSource, /std::chrono::hours\(1\)/);
});

test("the archive patch bundle and the per-file declarations the build applies agree", async () => {
  // At 0.31.6 the implementation manifest also carried an upgrade chain for checkouts patched at an
  // earlier stage. The 0.32.3 patch is applied to a fresh checkout of the new revision, so neither
  // manifest has upgrades (specs/orvlet-engine-metal-pipeline-archives-v153-row-1208.md).
  const packageURL = new URL("../packages/desktop/native/orvlet-engine/", import.meta.url);
  const lock = JSON.parse(await readFile(new URL("Package.resolved", packageURL), "utf8"));
  const pin = lock.pins.find((entry: { identity: string }) => entry.identity === "mlx-swift");
  const umbrella = JSON.parse(await readFile(new URL("patches/mlx-swift-metal-binary-archive-v153-row-1208.json", packageURL), "utf8"));
  const sources = JSON.parse(await readFile(new URL("../../../../third-party/orvlet-engine/sources.json", packageURL), "utf8"));
  const declared = sources.components
    .flatMap((component: { localPatches?: { manifest: string }[] }) => component.localPatches ?? [])
    .map((patch: { manifest: string }) => patch.manifest)
    .filter((manifest: string) => manifest.includes("metal-binary-archive"))
    .sort();
  assert.deepEqual(declared, [
    "patches/mlx-swift-metal-binary-archive-device-cpp-v153-row-1208.json",
    "patches/mlx-swift-metal-binary-archive-device-h-v153-row-1208.json",
  ]);
  assert.equal(umbrella.revision, pin?.state?.revision);
  if (pin?.state?.version !== undefined) assert.equal(umbrella.version, pin.state.version);
  assert.match(umbrella.runtimeWarmArchive.cacheDirectory, new RegExp(`/mlx-swift-${umbrella.version.replaceAll(".", "\\.")}/`));
  for (const manifestPath of declared) {
    const entry = JSON.parse(await readFile(new URL(manifestPath, packageURL), "utf8"));
    assert.equal(entry.revision, umbrella.revision, manifestPath);
    assert.equal(entry.version, umbrella.version, manifestPath);
    const umbrellaEntry = umbrella.patches.find((candidate: { file: string }) => candidate.file === entry.file);
    assert.ok(umbrellaEntry, `${entry.file} is in the archive patch bundle`);
    assert.equal(umbrellaEntry.beforeSha256, entry.beforeSha256, entry.file);
    assert.equal(umbrellaEntry.afterSha256, entry.afterSha256, entry.file);
    assert.equal(umbrellaEntry.patch, entry.patch, entry.file);
    assert.deepEqual(umbrellaEntry.upgrades, entry.upgrades, entry.file);
    for (const upgrade of entry.upgrades ?? []) {
      assert.equal(upgrade.patches.at(-1).afterSha256, entry.afterSha256);
      assert.notEqual(upgrade.beforeSha256, entry.beforeSha256);
    }
  }
});
