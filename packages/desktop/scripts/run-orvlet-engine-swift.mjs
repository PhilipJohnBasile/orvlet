#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { readFile } from "node:fs/promises";
import { prepareLlamaValidation } from "./prepare-llama-validation.mjs";
import { join } from "node:path";
import { runCommand } from "../../../scripts/spawn-command.mjs";
import { enginePackageDirectory, prepareOrvletEngineSwift } from "./prepare-orvlet-engine-swift.mjs";
import { prepareOrvletJPEG } from "./prepare-orvlet-jpeg.mjs";

const arguments_ = process.argv.slice(2);
if (!["build", "test"].includes(arguments_[0])) throw new Error("Usage: node packages/desktop/scripts/run-orvlet-engine-swift.mjs <build|test> [Swift arguments]");
const env = {
  ...process.env,
  ORVLET_ENGINE_LLAMA_PREFIX: process.env.ORVLET_ENGINE_LLAMA_PREFIX ?? join(enginePackageDirectory, ".build/llama/install"),
  ORVLET_ENGINE_LLAMA_SOURCE: process.env.ORVLET_ENGINE_LLAMA_SOURCE ?? join(enginePackageDirectory, ".build/llama/llama.cpp-e50c254a22c590c9d2a60db86690d48d42497e2b"),
  // The same verified libjpeg-turbo the desktop build links (reused when already installed). The
  // package's relative default resolves against the wrong directory under SwiftPM's build system.
  ORVLET_ENGINE_JPEG_PREFIX: process.env.ORVLET_ENGINE_JPEG_PREFIX ?? await prepareOrvletJPEG({ packageDir: enginePackageDirectory, cmake: "cmake" }),
  // Tests run with the engine executable's own precision default (EngineMain sets it when unset;
  // specs/orvlet-engine.md): full float32 rather than TF32 on NAX GPUs. An explicit choice is kept.
  ...(arguments_[0] === "test" ? { MLX_ENABLE_TF32: process.env.MLX_ENABLE_TF32 ?? "0" } : {}),
};
const llamaStamp = await prepareLlamaValidation(enginePackageDirectory, env.ORVLET_ENGINE_LLAMA_SOURCE, { verifyOnly: true });
if ((await readFile(join(env.ORVLET_ENGINE_LLAMA_PREFIX, "receipt"), "utf8")) !== llamaStamp) throw new Error("Stale llama libraries: run build-orvlet-engine.mjs --llama-only");
await prepareOrvletEngineSwift({ env });
runCommand("/usr/bin/swift", arguments_, { cwd: enginePackageDirectory, env });
