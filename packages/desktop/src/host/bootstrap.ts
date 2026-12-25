import * as nodeModule from "node:module";
import { readdir, rm } from "node:fs/promises";
import { getAppConfigDir } from "@orvlet/services/paths";
import { ORVLET_VERSION } from "@orvlet/shared/version";
import { runHostBootstrap, type CompileCacheModule } from "./hostCompileCache.js";

// Local Host entry (`out/host/index.js`, the module Main forks). It enables the V8 compile cache
// and then loads the Host (`out/host/hostMain.js`, built from ./index.ts). See
// specs/standalone-desktop.md, "Local Host compile cache". Keep the static imports minimal: modules
// imported here are compiled before the cache is on.
await runHostBootstrap({
  getAppConfigDir,
  version: ORVLET_VERSION,
  env: process.env,
  compileCacheModule: nodeModule as unknown as CompileCacheModule,
  importHost: () => import("./index.js"),
  setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
  readdir: (path) => readdir(path),
  rm: (path, options) => rm(path, options),
});
