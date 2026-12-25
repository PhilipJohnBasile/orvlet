/**
 * Scanning in the process runner: walker + domain The accumulator + The bulk detection.
 * Worker The entrance ( desktop main)All of the tests are called here runStorageScan, There is only one scan route.
 */
import type { StorageScanProgress, VolumeProbePort } from "../app/ports.js";
import type { StoragePathError, StorageRootSpec, StorageRootUsage } from "@orvlet/shared";
import { createStorageUsageAccumulator } from "../domain/usageAggregate.js";
import { walkStorageRoot } from "./fsWalker.js";
import { createFsVolumeProbe } from "./volumeProbe.js";

interface RunStorageScanOptions {
  roots: StorageRootSpec[];
  signal: AbortSignal;
  onProgress: (progress: StorageScanProgress) => void;
  volumeProbe?: VolumeProbePort;
  /** the minimum interval of reporting progress; runner You also keep it out, avoid it Worker flush messages to the main thread. Default 300ms. */
  progressIntervalMs?: number;
  concurrency?: number;
  now?: () => number;
}

export async function runStorageScan(options: RunStorageScanOptions): Promise<StorageScanProgress> {
  const now = options.now ?? Date.now;
  const probe = options.volumeProbe ?? createFsVolumeProbe();
  const interval = options.progressIntervalMs ?? 300;
  const errors: StoragePathError[] = [];
  const finished: StorageRootUsage[] = [];
  let lastReportAt = -Infinity;

  for (const root of options.roots) {
    const accumulator = createStorageUsageAccumulator(root);
    const volume = await probe.probe(root.path);
    const report = () => {
      lastReportAt = now();
      options.onProgress({
        roots: [...finished, accumulator.snapshot(volume)],
        errors: [...errors],
      });
    };
    await walkStorageRoot({
      rootPath: root.path,
      signal: options.signal,
      concurrency: options.concurrency,
      onEntry: (entry) => {
        accumulator.add(entry);
        if (now() - lastReportAt >= interval) report();
      },
      onError: (error) => errors.push({ ...error, path: `${root.id}:${error.path}` }),
    });
    finished.push(accumulator.snapshot(volume));
  }
  const progress = { roots: finished, errors };
  options.onProgress(progress);
  return progress;
}
