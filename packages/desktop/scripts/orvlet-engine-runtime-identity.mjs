// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// One compatibility identity for native embedding vectors
// (specs/orvlet-engine-embedding-runtime-identity.md). The Swift constant in
// NativeEmbeddingRuntime.swift, Package.swift, Package.resolved and
// third-party/orvlet-engine/sources.json must name the same dependency revisions, and the local
// MLX patch set must equal the one the constant was bound with or carry a reviewed
// "no embedding numerics change" entry. `node orvlet-engine-runtime-identity.mjs` checks the
// repository; the engine build writes the result as the packaged RUNTIME-IDENTITY.json receipt.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
export const defaultRuntimeIdentityPaths = Object.freeze({
  packageDirectory: resolve(scriptDir, "..", "native", "orvlet-engine"),
  sourcesPath: resolve(scriptDir, "..", "..", "..", "third-party", "orvlet-engine", "sources.json"),
});

const REVISION = /^[0-9a-f]{40}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;

/** Bound dependencies: Swift constant names, SwiftPM pin identity and how Package.swift pins it. */
const BOUND = [
  // Since the owner-approved 2026-10-29 MLX 0.32.4 bump, mlx-swift is pinned by revision: the
  // "mlx v0.32.4" commit has no SwiftPM version tag (mlx-swift publishes no 0.32.4), and the
  // mlxSwiftVersion constant then names the MLX version that revision carries, cross-checked
  // against sources.json and (when present) the checkout's mlx/mlx/version.h.
  { pin: "mlx-swift", version: "mlxSwiftVersion", revision: "mlxSwiftRevision", packageSwift: "revision" },
  { pin: "mlx-swift-lm", revision: "mlxSwiftLMRevision", packageSwift: "revision" },
  { pin: "swift-transformers", version: "tokenizersVersion", revision: "tokenizersRevision", packageSwift: "exact" },
];

export class RuntimeIdentityError extends Error {}

function fail(message) {
  throw new RuntimeIdentityError(message);
}

function parseJSON(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    return fail(`${label} is not valid JSON.`);
  }
}

/** The string constants of NativeEmbeddingRuntime.swift. */
export function parseSwiftConstants(source) {
  const constants = {};
  for (const match of source.matchAll(/^\s*static let (\w+) = "([^"\\]*)"\s*$/gmu)) constants[match[1]] = match[2];
  for (const { version, revision } of BOUND) {
    if (version && !/^\d+\.\d+\.\d+$/u.test(constants[version] ?? "")) fail(`NativeEmbeddingRuntime.${version} is missing or invalid.`);
    if (!REVISION.test(constants[revision] ?? "")) fail(`NativeEmbeddingRuntime.${revision} is missing or invalid.`);
  }
  return constants;
}

/** The same strings NativeEmbeddingRuntime.mlx and .coreML produce. */
export function runtimeStrings(constants) {
  const tokenizers = `tokenizers-${constants.tokenizersVersion}@${constants.tokenizersRevision}`;
  return {
    mlx: `mlx-swift-${constants.mlxSwiftVersion}@${constants.mlxSwiftRevision}/lm-${constants.mlxSwiftLMRevision}/${tokenizers}`,
    coreML: `CoreML/CoreML.framework/${tokenizers}`,
  };
}

/** SHA-256 over every declared local patch manifest, in a stable order. */
export async function patchSetDigest(sources, packageDirectory) {
  const entries = [];
  for (const component of sources.components ?? []) {
    for (const entry of component.localPatches ?? []) {
      if (typeof entry?.manifest !== "string" || entry.manifest.includes("..")) fail(`Invalid local patch declaration for ${component.id}.`);
      const bytes = await readFile(join(packageDirectory, entry.manifest)).catch(() => fail(`Missing local patch manifest: ${entry.manifest}`));
      entries.push(`${component.id}\0${entry.manifest}\0${createHash("sha256").update(bytes).digest("hex")}\n`);
    }
  }
  entries.sort();
  return { sha256: createHash("sha256").update(entries.join("")).digest("hex"), patches: entries.length };
}

function pinsOf(resolved) {
  if (!Array.isArray(resolved?.pins)) fail("Package.resolved has no pins.");
  return new Map(resolved.pins.map((pin) => [pin.identity, pin]));
}

/**
 * Verifies agreement and returns the packaged receipt. Throws RuntimeIdentityError with the first
 * disagreement; nothing is written here.
 */
export async function verifyRuntimeIdentity(paths = defaultRuntimeIdentityPaths) {
  const { packageDirectory, sourcesPath } = paths;
  const read = (file, label) => readFile(file, "utf8").catch(() => fail(`${label} is missing.`));
  const swiftPath = join(packageDirectory, "Sources", "OrvletEngine", "NativeEmbeddingRuntime.swift");
  const [swiftSource, packageSwift, resolvedText, sourcesText, reviewText] = await Promise.all([
    read(swiftPath, "NativeEmbeddingRuntime.swift"),
    read(join(packageDirectory, "Package.swift"), "Package.swift"),
    read(join(packageDirectory, "Package.resolved"), "Package.resolved"),
    read(sourcesPath, "sources.json"),
    read(join(packageDirectory, "embedding-runtime-identity.json"), "embedding-runtime-identity.json"),
  ]);
  const constants = parseSwiftConstants(swiftSource);
  const pins = pinsOf(parseJSON(resolvedText, "Package.resolved"));
  const sources = parseJSON(sourcesText, "sources.json");
  const review = parseJSON(reviewText, "embedding-runtime-identity.json");
  const components = new Map((sources.components ?? []).map((component) => [component.id, component]));
  const dependencies = {};
  for (const bound of BOUND) {
    const revision = constants[bound.revision];
    const version = bound.version ? constants[bound.version] : undefined;
    const pin = pins.get(bound.pin);
    if (!pin) fail(`Package.resolved does not pin ${bound.pin}.`);
    if (pin.state?.revision !== revision) fail(`Package.resolved pins ${bound.pin} at ${pin.state?.revision}, but NativeEmbeddingRuntime names ${revision}.`);
    if (version && bound.packageSwift !== "revision" && pin.state?.version !== version) fail(`Package.resolved pins ${bound.pin} ${pin.state?.version}, but NativeEmbeddingRuntime names ${version}.`);
    if (version && bound.packageSwift === "revision" && pin.state?.version !== undefined) {
      fail(`Package.resolved records version ${pin.state?.version} for the revision-pinned ${bound.pin}; the pin style changed - review the identity contract.`);
    }
    const declared = bound.packageSwift === "exact"
      ? new RegExp(`/${bound.pin}"\\s*,\\s*exact:\\s*"${version.replaceAll(".", "\\.")}"`, "u")
      : new RegExp(`/${bound.pin}"\\s*,\\s*revision:\\s*"${revision}"`, "u");
    if (!declared.test(packageSwift)) fail(`Package.swift does not pin ${bound.pin} to ${version ?? revision}.`);
    const component = components.get(bound.pin);
    if (!component || !String(component.source ?? "").endsWith(`@ ${revision}`)) fail(`sources.json does not record ${bound.pin} @ ${revision}.`);
    if (version && bound.packageSwift === "revision" && component.version !== version) {
      fail(`sources.json records ${bound.pin} version ${component.version}, but NativeEmbeddingRuntime names ${version}.`);
    }
    dependencies[bound.pin] = { ...(version ? { version } : {}), revision };
  }
  const strings = runtimeStrings(constants);
  // Ground truth for the MLX version the pin carries, checked whenever the checkout is present.
  const mlxVersionHeader = await readFile(
    join(packageDirectory, ".build/checkouts/mlx-swift/Source/Cmlx/mlx/mlx/version.h"), "utf8",
  ).catch(() => null);
  if (mlxVersionHeader !== null) {
    const parts = ["MAJOR", "MINOR", "PATCH"].map((word) => {
      const match = new RegExp(`#define MLX_VERSION_${word} (\\d+)`, "u").exec(mlxVersionHeader);
      return match ? match[1] : null;
    });
    if (parts.includes(null)) fail("mlx/mlx/version.h does not declare MLX_VERSION_MAJOR/MINOR/PATCH.");
    if (parts.join(".") !== constants.mlxSwiftVersion) {
      fail(`The pinned mlx-swift checkout carries MLX ${parts.join(".")} but NativeEmbeddingRuntime.mlxSwiftVersion names ${constants.mlxSwiftVersion}.`);
    }
  }
  if (review?.schemaVersion !== 1 || review.runtime !== strings.mlx || !SHA256.test(review.boundPatchSetSha256 ?? "") ||
      !Array.isArray(review.reviewedPatchSets)) {
    fail("embedding-runtime-identity.json must record schemaVersion 1, the current NativeEmbeddingRuntime.mlx string and the bound patch-set SHA-256.");
  }
  const patchSet = await patchSetDigest(sources, packageDirectory);
  const reviewed = review.reviewedPatchSets.find((entry) => entry?.sha256 === patchSet.sha256);
  if (patchSet.sha256 !== review.boundPatchSetSha256 &&
      !(reviewed?.embeddingNumerics === "unchanged" && typeof reviewed.reason === "string" && reviewed.reason.trim())) {
    fail(
      `The local MLX patch set changed (${patchSet.sha256}). Either bump NativeEmbeddingRuntime and set boundPatchSetSha256, ` +
        `or add a reviewedPatchSets entry {sha256, embeddingNumerics: "unchanged", reason} in embedding-runtime-identity.json.`,
    );
  }
  return {
    schemaVersion: 1,
    runtime: strings,
    dependencies,
    patchSet: { sha256: patchSet.sha256, patches: patchSet.patches, binding: patchSet.sha256 === review.boundPatchSetSha256 ? "bound" : "reviewed-unchanged" },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verifyRuntimeIdentity()
    .then((receipt) => process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`))
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
