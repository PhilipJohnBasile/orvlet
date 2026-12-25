#!/usr/bin/env node

// Builds the Orvlet Engine, the bundled local inference helper (specs/orvlet-engine.md): a Swift
// package in native/orvlet-engine that runs MLX models through MLX Swift and GGUF models through
// llama.cpp, both linked into one executable that Main supervises.
//
// Steps:
// 1. llama.cpp at a pinned revision, as static libraries with the Metal backend. The source archive
//    comes from ORVLET_ENGINE_LLAMA_CPP_ARCHIVE (a local copy) or GitHub, and must match the pinned
//    SHA-256. The build is cached under native/orvlet-engine/.build/llama and reused.
// 2. `swift build -c release` of the package (dependencies pinned in Package.resolved).
// 3. The executable and its resource bundles (MLX's Metal library among them) are copied to
//    resources/orvlet-engine/, which electron-builder ships as Contents/Resources/orvlet-engine.
// 4. The external inference SDK is staged under resources/orvlet-engine/sdk only when requested.
//    ORVLET_BUNDLE_ENGINE_SDK=1 enables staging and packaging. ORVLET_SKIP_INFERENCE_SDK explicitly
//    controls staging when supplied (specs/macos-slim-packaging.md).
// The embedding runtime identity is verified first and shipped as RUNTIME-IDENTITY.json
// (specs/orvlet-engine-embedding-runtime-identity.md).
//
// macOS on Apple Silicon only. Without Swift, CMake or the Metal toolchain the engine is not
// built, and the desktop app reports the Orvlet Engine as not included rather than pretending it
// works. ORVLET_SKIP_ORVLET_ENGINE=1 skips the build.

import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { access, cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import process from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand, runCommandAndReadStdout } from "../../../scripts/spawn-command.mjs";
import { buildInferenceSdk } from "../native/orvlet-inference-ffi/build-sdk.v153Row1220.mjs";
import { verifyRuntimeIdentity } from "./orvlet-engine-runtime-identity.mjs";
import { prepareOrvletEngineSwift } from "./prepare-orvlet-engine-swift.mjs";
import { prepareLlamaValidation } from "./prepare-llama-validation.mjs";
import { prepareOrvletFIMRetriever } from "./prepare-orvlet-fim-retriever.mjs";
import { prepareOrvletJPEG } from "./prepare-orvlet-jpeg.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const packageDir = join(desktopRoot, "native", "orvlet-engine");
const outputDir = join(desktopRoot, "resources", "orvlet-engine");
const log = (message) => console.log(`[orvlet-engine] ${message}`);
const swiftReleaseArgs = [
  "build", "-c", "release", "-Xlinker", "-dead_strip",
  "-Xcc", `-ffile-prefix-map=${packageDir}=orvlet-engine`,
  "-Xswiftc", "-file-prefix-map", "-Xswiftc", `${packageDir}=orvlet-engine`,
];

/**
 * llama.cpp e50c254a (21 November 2026), upgraded from v1.0.0 (2d8a3250, 13 November 2026). Adds
 * native Metal GGUF support for Inkling 2 (`inkling2`, `inkling2_loop` with co-located loop states
 * and Inkling chat parser), DeepSeek V4.1 (`deepseek41`), MiniMax M3.1 (`minimax-m3`), Kimi K3/K3.1
 * (`kimi-k3`, `kimi-k31`), SenseNova U1, and newer November 2026 GGUF architectures while
 * preserving `llama_kv_cell_ext` layout.
 */
export const LLAMA_CPP_REVISION = "e50c254a22c590c9d2a60db86690d48d42497e2b";
export const LLAMA_CPP_ARCHIVE_SHA256 = "6c22e8a1fc8a31422317041a42a0af67c13ea48120e65e4568348104fdad7e3e";
// Static-library identity includes the exact local tensor-validation patch.

async function isExecutable(path) {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function which(command) {
  try {
    return String(runCommandAndReadStdout("/usr/bin/which", [command])).trim() || null;
  } catch {
    return null;
  }
}

async function sha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function obtainArchive(llamaDir) {
  const archive = join(llamaDir, `source-${LLAMA_CPP_REVISION}.tar.gz`);
  if (!existsSync(archive)) {
    const local = process.env.ORVLET_ENGINE_LLAMA_CPP_ARCHIVE;
    if (local) {
      log(`using llama.cpp archive ${local}`);
      await cp(local, archive);
    } else {
      const url = `https://codeload.github.com/ggml-org/llama.cpp/tar.gz/${LLAMA_CPP_REVISION}`;
      log(`downloading llama.cpp ${LLAMA_CPP_REVISION.slice(0, 12)} from GitHub`);
      const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
      if (!response.ok) throw new Error(`llama.cpp download failed: HTTP ${response.status}`);
      await writeFile(`${archive}.partial`, Buffer.from(await response.arrayBuffer()));
      await cp(`${archive}.partial`, archive);
      await rm(`${archive}.partial`, { force: true });
    }
  }
  const actual = await sha256(archive);
  if (actual !== LLAMA_CPP_ARCHIVE_SHA256) {
    await rm(archive, { force: true });
    throw new Error(`llama.cpp archive integrity check failed (expected ${LLAMA_CPP_ARCHIVE_SHA256}, got ${actual})`);
  }
  return archive;
}

/** Builds (or reuses) the pinned llama.cpp static libraries; returns the install prefix and source. */
async function prepareLlamaCpp(cmake) {
  const llamaDir = join(packageDir, ".build", "llama");
  const prefix = join(llamaDir, "install");
  const source = join(llamaDir, `llama.cpp-${LLAMA_CPP_REVISION}`);
  const receipt = join(prefix, "receipt");
  const stamp = existsSync(join(source, "src/llama-model-loader.cpp")) ? await prepareLlamaValidation(packageDir, source) : null;
  if (stamp && existsSync(receipt) && (await readFile(receipt, "utf8")) === stamp && existsSync(join(source, "common"))) {
    return { prefix, source };
  }
  await mkdir(llamaDir, { recursive: true });
  const archive = await obtainArchive(llamaDir);
  if (!existsSync(join(source, "include", "llama.h"))) {
    runCommand("/usr/bin/tar", ["-xzf", archive, "-C", llamaDir]);
  }
  const verifiedStamp = await prepareLlamaValidation(packageDir, source);
  const build = join(llamaDir, `build-${LLAMA_CPP_REVISION}`);
  const started = Date.now();
  runCommand(cmake, [
    "-S", source, "-B", build,
    `-DCMAKE_PROJECT_INCLUDE=${join(scriptDir, "engine-source-paths.cmake")}`,
    "-DCMAKE_BUILD_TYPE=Release", `-DCMAKE_INSTALL_PREFIX=${prefix}`,
    "-DCMAKE_OSX_DEPLOYMENT_TARGET=15.0", "-DCMAKE_OSX_ARCHITECTURES=arm64",
    "-DBUILD_SHARED_LIBS=OFF", "-DGGML_BACKEND_DL=OFF", "-DGGML_METAL=ON",
    "-DGGML_METAL_EMBED_LIBRARY=ON", "-DGGML_NATIVE=OFF", "-DGGML_OPENMP=OFF",
    "-DGGML_BLAS=OFF", "-DGGML_ACCELERATE=ON", "-DGGML_CCACHE=OFF",
    // The RPC backend places assigned layers on a paired worker Engine's Metal device; its raw
    // listener is loopback-only behind a TLS 1.3 PSK tunnel (row 502). RDMA stays off: a weakly
    // linked librdma is not part of the qualified build.
    "-DGGML_RPC=ON", "-DGGML_RPC_RDMA=OFF",
    "-DLLAMA_BUILD_COMMON=ON", "-DLLAMA_BUILD_EXAMPLES=OFF", "-DLLAMA_BUILD_TOOLS=OFF",
    "-DLLAMA_BUILD_TESTS=OFF", "-DLLAMA_BUILD_MTMD=ON", "-DMTMD_VIDEO=OFF", "-DLLAMA_BUILD_APP=OFF",
    "-DLLAMA_OPENSSL=OFF", "-DLLAMA_SUBPROCESS=OFF", "-DLLAMA_LLGUIDANCE=OFF",
  ]);
  runCommand(cmake, ["--build", build, "--parallel", "8"]);
  // Install into an empty prefix so nothing from another revision survives.
  await rm(prefix, { recursive: true, force: true });
  runCommand(cmake, ["--install", build]);
  // The common libraries are build-only targets upstream, not part of its install.
  for (const library of [
    "common/libllama-common.a",
    "common/libllama-common-base.a",
    "vendor/cpp-httplib/libcpp-httplib.a",
    "vendor/hash/libvendor-hash.a",
  ]) {
    await cp(join(build, library), join(prefix, "lib", library.split("/").pop()));
  }
  await writeFile(receipt, verifiedStamp);
  log(`built llama.cpp in ${Math.round((Date.now() - started) / 1000)} s`);
  return { prefix, source };
}

/**
 * The notices of everything compiled into the engine, from third-party/orvlet-engine/sources.json.
 * Shipped beside the executable, like the native search tools' notices.
 */
async function writeNotices() {
  const repositoryRoot = resolve(desktopRoot, "..", "..");
  const inventory = JSON.parse(await readFile(join(repositoryRoot, "third-party", "orvlet-engine", "sources.json"), "utf8"));
  const attribution = (inventory.attributionNotes ?? []).map(
    (note) => `ATTRIBUTION — ${note.component} (${note.license}, ${note.source}): ${note.term} ${note.status}`,
  );
  const parts = ["ORVLET ENGINE THIRD-PARTY NOTICES\n", inventory.scope, inventory.engineOrigin, ...attribution];
  const seen = new Map();
  for (const component of inventory.components) {
    for (const notice of component.notices) {
      const bytes = await readFile(join(repositoryRoot, notice.file));
      if (createHash("sha256").update(bytes).digest("hex") !== notice.sha256) {
        throw new Error(`Changed Orvlet Engine notice: ${notice.file}`);
      }
      const entry = seen.get(notice.sha256) ?? { text: bytes.toString("utf8"), components: [] };
      entry.components.push(`${component.id} ${component.version} (${component.license})`);
      seen.set(notice.sha256, entry);
    }
  }
  for (const entry of seen.values()) parts.push(`\n===== ${entry.components.join("; ")} =====\n`, entry.text);
  await writeFile(join(outputDir, "THIRD-PARTY-NOTICES.txt"), `${parts.join("\n\n")}\n`);
  await cp(join(packageDir, "patches"), join(outputDir, "patches"), { recursive: true });
  await writeFile(join(outputDir, "SOURCES.json"), `${JSON.stringify(inventory, null, 2)}\n`);
}

async function main() {
  if (process.env.ORVLET_SKIP_ORVLET_ENGINE === "1") {
    log("skipped (ORVLET_SKIP_ORVLET_ENGINE=1)");
    return;
  }
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    log("skipped: the Orvlet Engine runs on macOS on Apple Silicon only");
    return;
  }
  const swift = (await isExecutable("/usr/bin/swift")) ? "/usr/bin/swift" : which("swift");
  const cmake = which("cmake");
  if (!swift) {
    log("skipped: no Swift toolchain (install Xcode)");
    return;
  }
  if (!cmake) {
    log("skipped: CMake is needed to build llama.cpp (brew install cmake)");
    return;
  }
  // Embedding vectors carry these revisions; a disagreement fails before anything is built.
  const runtimeIdentity = await verifyRuntimeIdentity();
  const llama = await prepareLlamaCpp(cmake);
  if (process.argv.includes("--llama-only")) return;
  const jpeg = await prepareOrvletJPEG({ packageDir, cmake, log });
  const cargo = which("cargo") ?? "cargo";
  const fimRetrieverLib = prepareOrvletFIMRetriever({ packageDir, cargo, log });
  const started = Date.now();
  const env = {
    ...process.env,
    ORVLET_ENGINE_LLAMA_PREFIX: llama.prefix,
    ORVLET_ENGINE_LLAMA_SOURCE: llama.source,
    ORVLET_ENGINE_JPEG_PREFIX: jpeg,
    ORVLET_ENGINE_FIM_RETRIEVER_LIB: fimRetrieverLib,
  };
  await prepareOrvletEngineSwift({ env });
  runCommand(swift, [...swiftReleaseArgs, "--product", "orvlet-engine"], { cwd: packageDir, env });
  const binDir = String(
    runCommandAndReadStdout(swift, [...swiftReleaseArgs, "--show-bin-path"], { cwd: packageDir, env }),
  ).trim();
  const executable = join(binDir, "orvlet-engine");
  if (!(await isExecutable(executable))) throw new Error(`the build produced no executable at ${executable}`);
  const bundles = (await readdir(binDir)).filter((name) => name.endsWith(".bundle"));
  if (!bundles.includes("mlx-swift_Cmlx.bundle")) {
    throw new Error("MLX's Metal library bundle is missing; install the Metal toolchain (xcodebuild -downloadComponent MetalToolchain)");
  }
  await rm(outputDir, { recursive: true, force: true });
  await mkdir(outputDir, { recursive: true });
  const stagedExecutable = join(outputDir, "orvlet-engine");
  await cp(executable, stagedExecutable);
  if (process.platform === "darwin") {
    const stripBin = existsSync("/usr/bin/strip") ? "/usr/bin/strip" : "strip";
    runCommand(stripBin, ["-x", stagedExecutable], { cwd: packageDir, env });
  }
  for (const bundle of bundles) {
    await cp(join(binDir, bundle), join(outputDir, bundle), { recursive: true });
  }
  await copyGgufConverter(llama.source);
  await writeNotices();
  await writeFile(join(outputDir, "RUNTIME-IDENTITY.json"), `${JSON.stringify(runtimeIdentity, null, 2)}\n`);
  log(`built ${join(outputDir, "orvlet-engine")} in ${Math.round((Date.now() - started) / 1000)} s (${bundles.length} resource bundles)`);
  const skipInferenceSdk = process.env.ORVLET_SKIP_INFERENCE_SDK;
  const stageInferenceSdk = skipInferenceSdk !== "1" &&
    (process.env.ORVLET_BUNDLE_ENGINE_SDK === "1" || skipInferenceSdk === "0");
  if (!stageInferenceSdk) {
    log("inference SDK staging disabled");
    return;
  }
  const sdkStarted = Date.now();
  runCommand(swift, [...swiftReleaseArgs, "--product", "OrvletInferenceFFI"], { cwd: packageDir, env });
  await buildInferenceSdk({ binDir, outputDir, log });
  log(`built the in-process inference library and SDK in ${Math.round((Date.now() - sdkStarted) / 1000)} s`);
}

/**
 * llama.cpp's Hugging Face → GGUF converter from the same pinned source (MIT), for Train and export's
 * GGUF export (specs/train-and-export.md). Python source only; it runs in the user's add-on.
 */
async function copyGgufConverter(source) {
  const target = join(outputDir, "gguf-converter");
  await mkdir(target, { recursive: true });
  await cp(join(source, "convert_hf_to_gguf.py"), join(target, "convert_hf_to_gguf.py"));
  await cp(join(source, "conversion"), join(target, "conversion"), { recursive: true, filter: (path) => !path.includes("__pycache__") });
  await cp(join(source, "gguf-py"), join(target, "gguf-py"), { recursive: true, filter: (path) => !path.includes("__pycache__") && !path.includes("/tests") });
  await cp(join(source, "LICENSE"), join(target, "LICENSE"));
}

await main();
