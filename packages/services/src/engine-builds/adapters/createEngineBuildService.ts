// Engine builds: composition of the run owner with Orvlet-owned run storage, the checkpoint/target
// inspector, the Orvlet Engine process runtime and the device lock.
import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { EngineBuildService } from "../app/engineBuildService.js";
import type { EngineBuildRuntimePort } from "../app/ports.js";
import { EngineBuildDeviceLock } from "./engineBuildDeviceLock.js";
import { OrvletEngineBuildRuntime } from "./engineBuildEngineRuntime.js";
import { EngineBuildFileStore } from "./engineBuildFileStore.js";
import { EngineBuildInspector } from "./engineBuildInspector.js";

export async function createEngineBuildService(options: { root: string; runtime?: EngineBuildRuntimePort }): Promise<EngineBuildService> {
  await mkdir(options.root, { recursive: true, mode: 0o700 });
  return new EngineBuildService({
    store: new EngineBuildFileStore(options.root),
    inspector: new EngineBuildInspector(),
    runtime: options.runtime ?? new OrvletEngineBuildRuntime(),
    lock: new EngineBuildDeviceLock(options.root),
    clock: {
      now: () => new Date(),
      newId: (prefix) => `${prefix}-${randomUUID().replaceAll("-", "").slice(0, 20)}`,
      sha256: (text) => createHash("sha256").update(text).digest("hex"),
    },
  });
}
