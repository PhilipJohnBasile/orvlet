// One real download of the pinned Node.js runtime from nodejs.org through the product code
// (ensureRemoteNodeRuntime with the shipped manifest and the real fetch), then an offline reuse of
// the cached copy. Writes a JSON receipt. Network; run by hand:
//   pnpm exec tsx tests/fixtures/remote-node-runtime-real-download.ts <platform> <cache-dir> <receipt.json>
import { writeFile } from "node:fs/promises";
import { ensureRemoteNodeRuntime } from "../../packages/server/src/remote/remoteNodeRuntimeCache.ts";
import { REMOTE_NODE_RUNTIME_MANIFEST } from "../../packages/server/src/remote/remoteNodeRuntimeManifest.ts";

const [platformArch, cacheDir, receiptPath] = process.argv.slice(2);
if (!platformArch || !cacheDir || !receiptPath) {
  console.error("usage: remote-node-runtime-real-download.ts <platform> <cache-dir> <receipt.json>");
  process.exit(2);
}
const logs: string[] = [];
const started = Date.now();
const downloaded = await ensureRemoteNodeRuntime({ platformArch, cacheDir, isOffline: () => false, log: (m) => logs.push(m) });
const downloadMs = Date.now() - started;
let offlineFetches = 0;
const reused = await ensureRemoteNodeRuntime({
  platformArch,
  cacheDir,
  isOffline: () => true,
  fetch: (async () => {
    offlineFetches += 1;
    throw new Error("no network while offline");
  }) as typeof fetch,
  log: (m) => logs.push(m),
});
const pin = REMOTE_NODE_RUNTIME_MANIFEST.platforms[platformArch as keyof typeof REMOTE_NODE_RUNTIME_MANIFEST.platforms];
const receipt = {
  date: new Date().toISOString(),
  platformArch,
  url: downloaded.url,
  source: downloaded.source,
  archiveBytes: pin.archiveBytes,
  archiveSha256: pin.archiveSha256,
  binarySha256: pin.binarySha256,
  downloadMs,
  offlineReuse: { source: reused.source, fetches: offlineFetches },
  logs: logs.filter((line) => !line.startsWith("download progress:")).concat(logs.filter((line) => line.startsWith("download progress:")).slice(-1)),
};
await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
console.log(JSON.stringify(receipt, null, 2));
if (downloaded.source !== "download" || reused.source !== "cache" || offlineFetches !== 0) process.exit(1);
