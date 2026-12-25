// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Stages the in-process inference SDK (specs/orvlet-engine-ffi-v153-row1220.md, "Build and
// packaging") from a release build of the engine package's OrvletInferenceFFI product:
//
//   sdk/include/orvlet_inference_ffi.h
//   sdk/lib/libOrvletInferenceFFI.dylib, sdk/lib/mlx.metallib (MLX loads it from beside the library)
//   sdk/python/orvlet_inference/, sdk/typescript/ (JavaScript, declarations, Node-API addon),
//   sdk/rust/orvlet-inference-ffi/ (crate source), sdk/examples/c/, sdk/README.md
//
// packages/desktop/scripts/build-orvlet-engine.mjs calls buildInferenceSdk after building the
// product. Run directly: node build-sdk.v153Row1220.mjs <swift release bin dir> <output dir>.
// NODE_INCLUDE_DIR overrides the Node-API headers (default: beside the running Node).

import { existsSync } from "node:fs";
import { access, cp, mkdir, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runCommand } from "../../../../scripts/spawn-command.mjs";

const packageDir = dirname(fileURLToPath(import.meta.url));
const repositoryDir = resolve(packageDir, "../../../..");

export const INFERENCE_LIBRARY = "libOrvletInferenceFFI.dylib";

/** Stages the SDK under `<outputDir>/sdk` and returns that directory. */
export async function buildInferenceSdk({ binDir, outputDir, log = console.log }) {
  const library = join(binDir, INFERENCE_LIBRARY);
  const metallib = join(binDir, "mlx-swift_Cmlx.bundle", "Contents", "Resources", "default.metallib");
  const nodeInclude = process.env.NODE_INCLUDE_DIR || join(resolve(dirname(process.execPath), ".."), "include", "node");
  const compiler = process.env.CXX || "clang++";
  await access(library, constants.R_OK);
  await access(metallib, constants.R_OK);
  await access(join(nodeInclude, "node_api.h"), constants.R_OK);

  const sdkDir = join(outputDir, "sdk");
  const typescriptDir = join(sdkDir, "typescript");
  const pythonDir = join(sdkDir, "python", "orvlet_inference");
  const rustDir = join(sdkDir, "rust", "orvlet-inference-ffi");
  await rm(sdkDir, { recursive: true, force: true });
  for (const directory of [join(sdkDir, "include"), join(sdkDir, "lib"), join(sdkDir, "examples", "c"), typescriptDir, pythonDir,
    join(rustDir, "src"), join(rustDir, "tests")]) {
    await mkdir(directory, { recursive: true });
  }

  const stagedLibrary = join(sdkDir, "lib", INFERENCE_LIBRARY);
  await cp(library, stagedLibrary);
  if (process.platform === "darwin") {
    const stripBin = existsSync("/usr/bin/strip") ? "/usr/bin/strip" : "strip";
    runCommand(stripBin, ["-x", stagedLibrary], { cwd: repositoryDir });
  }
  await cp(metallib, join(sdkDir, "lib", "mlx.metallib"));
  await cp(join(packageDir, "include", "orvlet_inference_ffi.h"), join(sdkDir, "include", "orvlet_inference_ffi.h"));
  await cp(join(packageDir, "examples", "c", "orvlet_inference_example.c"), join(sdkDir, "examples", "c", "orvlet_inference_example.c"));
  await cp(join(packageDir, "python", "orvlet_inference", "__init__.py"), join(pythonDir, "__init__.py"));
  await cp(join(packageDir, "python", "py.typed"), join(pythonDir, "py.typed"));
  for (const file of ["Cargo.toml", "Cargo.lock", join("src", "lib.rs"), join("tests", "live.rs")]) {
    await cp(join(packageDir, file), join(rustDir, file));
  }

  runCommand("pnpm", [
    "exec", "tsc", "--target", "ES2022", "--module", "NodeNext", "--moduleResolution", "NodeNext",
    "--strict", "--skipLibCheck", "--types", "node", "--declaration", "--rootDir", join(packageDir, "typescript"),
    "--outDir", typescriptDir, join(packageDir, "typescript", "index.ts"),
  ], { cwd: repositoryDir });
  runCommand(compiler, [
    "-std=c++17", "-O2", "-Wall", "-Werror", "-bundle", "-undefined", "dynamic_lookup",
    "-DNODE_GYP_MODULE_NAME=orvlet_inference_napi", "-I", nodeInclude,
    join(packageDir, "node", "orvlet_inference_napi.v153Row1220.cc"),
    "-o", join(typescriptDir, "orvlet_inference_napi.node"),
  ], { cwd: repositoryDir });
  await cp(join(packageDir, "typescript", "package.json"), join(typescriptDir, "package.json"));
  await cp(join(packageDir, "README.v153-row1220.md"), join(sdkDir, "README.md"));
  await writeFile(join(sdkDir, "NOTICE.txt"),
    "The Orvlet in-process inference library links the same third-party components as the Orvlet Engine;\n" +
    "their licenses are in ../THIRD-PARTY-NOTICES.txt. The SDK's own sources are Apache-2.0.\n");
  log(`[orvlet-inference-ffi] staged the C header, library, and Python/Node/Rust/C clients under ${sdkDir}`);
  return sdkDir;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [binDir, outputDir] = process.argv.slice(2);
  if (!binDir || !outputDir) {
    console.error("usage: node build-sdk.v153Row1220.mjs <swift release bin dir> <output dir>");
    process.exit(2);
  }
  await buildInferenceSdk({ binDir: resolve(binDir), outputDir: resolve(outputDir) });
}
