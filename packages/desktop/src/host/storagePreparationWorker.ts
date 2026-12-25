import { createRequire, enableCompileCache, flushCompileCache } from "node:module";
import { workerData } from "node:worker_threads";
import { z } from "zod";

// Worker entry for session storage preparation (specs/standalone-desktop.md, "Startup").
// It runs the same CLI bundle entry as before, but keeps a local V8 compile cache for it, so the
// bundle does not have to be parsed and compiled from scratch on every launch. The cache lives in
// the application data directory, is validated by Node against the source hash, and is never sent anywhere.
const data = z
  .object({ entry: z.string().min(1), compileCacheDir: z.string().min(1).optional() })
  .strict()
  .parse(workerData);

if (data.compileCacheDir) {
  try {
    enableCompileCache(data.compileCacheDir);
  } catch {
    // A missing or unwritable cache only costs speed.
  }
}
createRequire(import.meta.url)(data.entry);
try {
  // The bundle's top level has been compiled at this point; persist it before the host stops this worker.
  flushCompileCache();
} catch {
  // Same as above: the cache is an optimization only.
}
