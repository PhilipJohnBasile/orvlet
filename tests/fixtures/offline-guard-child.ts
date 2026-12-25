// Child process for tests/offline-guard.test.ts: installs the offline guard against a settings file
// and reports what each kind of connection does, one JSON line per probe.
import { execFile } from "node:child_process";
import dns from "node:dns";
import { writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import {
  createOfflineModeState,
  installNodeOfflineGuard,
  networkAuditFilePath,
} from "../../packages/shared/src/node/offline-guard.ts";

const [settingsFile, lanUrl, loopbackUrl] = process.argv.slice(2) as [string, string, string];
const state = installNodeOfflineGuard({
  state: createOfflineModeState({ settingsFile, env: {} }),
  processLabel: "test",
  auditFile: networkAuditFilePath(settingsFile),
});
await state.ready;

// RFC 5737 documentation address: never this Mac, and Seatbelt refuses it before any packet while
// offline. Only the offline probe uses it.
const OUTSIDE_URL = "http://192.0.2.1:9/";

async function probe(offlineProbe: boolean) {
  const fetchResult = async (url: string) => {
    try {
      const response = await fetch(url);
      return `ok:${await response.text()}`;
    } catch (error) {
      return `error:${(error as { cause?: { code?: string } }).cause?.code ?? (error as Error).message}`;
    }
  };
  const lookup = await dns.promises.lookup("example.invalid").then(
    () => "ok",
    (error: NodeJS.ErrnoException) => `error:${error.code}`,
  );
  const curl = async (url: string) =>
    promisify(execFile)("/usr/bin/curl", ["-s", "--max-time", "5", url]).then(
      ({ stdout }) => `ok:${stdout}`,
      (error: { code?: number }) => `error:${error.code}`,
    );
  return {
    offline: state.isOffline(),
    lanFetch: await fetchResult(lanUrl),
    loopbackFetch: await fetchResult(loopbackUrl),
    lookup,
    ...(offlineProbe ? { outsideCurl: await curl(OUTSIDE_URL) } : {}),
    lanCurl: await curl(lanUrl),
    loopbackCurl: await curl(loopbackUrl),
  };
}

process.stdout.write(`${JSON.stringify(await probe(true))}\n`);
// Turning the switch off applies without a restart.
await writeFile(settingsFile, JSON.stringify({ offlineMode: false }));
for (let attempt = 0; attempt < 100 && state.isOffline(); attempt += 1) {
  await new Promise((resolve) => setTimeout(resolve, 20));
}
process.stdout.write(`${JSON.stringify(await probe(false))}\n`);
