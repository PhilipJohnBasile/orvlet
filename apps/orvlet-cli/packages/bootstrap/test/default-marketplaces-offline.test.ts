// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/default-marketplaces-offline.test.ts
// specs/plugin-sources.md, "Default marketplaces": the catalog of a default source is fetched only through
// the ordinary update path, appends a connection-log entry when it is, and is never fetched (nor logged,
// nor stored as a failure) while Work offline is on. The real offline guard is installed in this process;
// fetch and `git` are tripwires, so nothing leaves this Mac.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { after, before } from "node:test";
import { installOfflineGuardForProcess } from "@orvlet/shared/offline-guard";
import {
  loadKnownMarketplacesSync,
  ensureDefaultPluginMarketplaces,
} from "@orvlet/adapters/plugins";
import {
  restoreDefaultOrvletPluginMarketplaces,
  updateOrvletPluginMarketplace,
} from "../src/plugins-marketplace-operations.ts";

let root: string;
let storage: string;
let workspace: string;
let settingsFile: string;
let auditFile: string;
let gitMarker: string;
let offlineState: Awaited<ReturnType<typeof installOfflineGuardForProcess>>;
const requests: string[] = [];
const savedPath = process.env.PATH;
const savedFetch = globalThis.fetch;

async function setOffline(offline: boolean): Promise<void> {
  await writeFile(settingsFile, JSON.stringify({ offlineMode: offline }));
  await offlineState.refresh();
  assert.equal(offlineState.isOffline(), offline);
}

async function auditEntries(): Promise<Array<Record<string, unknown>>> {
  // The audit writer appends asynchronously.
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (existsSync(auditFile)) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (!existsSync(auditFile)) return [];
  await new Promise((resolve) => setTimeout(resolve, 50));
  return (await readFile(auditFile, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const options = () => ({
  env: { PATH: process.env.PATH, HOME: root } as NodeJS.ProcessEnv,
  pluginStorageRoot: storage,
  skipUserConfig: true,
  workingDirectory: workspace,
});

before(async () => {
  root = await mkdtemp(join(tmpdir(), "orvlet-default-marketplaces-offline-"));
  storage = join(root, "plugins");
  workspace = join(root, "project");
  await mkdir(workspace, { recursive: true });
  const home = join(root, "desktop-home");
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  settingsFile = join(home, ".orvlet", "v2", "setting.json");
  auditFile = join(home, ".orvlet", "v2", "network-audit.jsonl");
  await writeFile(settingsFile, JSON.stringify({ offlineMode: false }));
  offlineState = await installOfflineGuardForProcess("agent", {
    ...process.env,
    ORVLET_DESKTOP_HOME_DIR: home,
  });
  const binDir = join(root, "bin");
  await mkdir(binDir);
  gitMarker = join(root, "git-was-run");
  await writeFile(join(binDir, "git"), `#!/bin/sh\ntouch "${gitMarker}"\necho "git is a test double" >&2\nexit 1\n`);
  await chmod(join(binDir, "git"), 0o755);
  process.env.PATH = `${binDir}${delimiter}${savedPath ?? ""}`;
  globalThis.fetch = ((input: unknown) => {
    requests.push(String(input));
    throw new Error("test double: no network");
  }) as typeof fetch;
  ensureDefaultPluginMarketplaces(storage);
});

after(async () => {
  process.env.PATH = savedPath;
  globalThis.fetch = savedFetch;
  offlineState.close();
  await rm(root, { recursive: true, force: true });
});

test("under Work offline a refresh of everything fetches no default, logs nothing and stores no failure", async () => {
  await setOffline(true);
  const before = loadKnownMarketplacesSync(storage);
  assert.ok(before.filter((record) => record.isDefault).length >= 8);
  const result = await updateOrvletPluginMarketplace({ ...options() });
  assert.deepEqual(result.marketplaces, []);
  assert.deepEqual(requests, [], "no request was attempted");
  assert.equal(existsSync(gitMarker), false, "git was not started");
  assert.deepEqual(await auditEntries(), [], "no connection-log entry");
  const after = loadKnownMarketplacesSync(storage);
  assert.ok(after.every((record) => record.lastRefreshFailure === undefined), "no failure was stored");
  assert.ok(after.every((record) => record.lastUpdated === undefined), "no catalog was loaded");
});

test("online, fetching one default goes through the ordinary update path and is logged once", async () => {
  await setOffline(false);
  await updateOrvletPluginMarketplace({ ...options(), marketplace: "cloudflare" });
  assert.ok(
    requests.some((url) => url.startsWith("https://")) || existsSync(gitMarker),
    "the add-source path attempted an https request or a git clone",
  );
  const record = loadKnownMarketplacesSync(storage).find((item) => item.id === "cloudflare");
  assert.ok(record?.lastRefreshFailure, "the failure (the test double has no network) is stored with its reason");
  assert.ok((record?.lastRefreshFailure?.message ?? "").length > 0);
  assert.equal(record?.lastUpdated, undefined);
  const entries = await auditEntries();
  assert.equal(entries.length, 1);
  assert.deepEqual(
    { host: entries[0]?.host, port: entries[0]?.port, decision: entries[0]?.decision, marketplace: entries[0]?.marketplace },
    { host: "github.com", port: 443, decision: "allowed", marketplace: "cloudflare/skills" },
  );
  // The other defaults were not touched.
  const others = loadKnownMarketplacesSync(storage).filter((item) => item.id !== "cloudflare");
  assert.ok(others.every((item) => item.lastRefreshFailure === undefined));
});

test("restoring defaults makes no request even while online", async () => {
  await setOffline(false);
  const requestsBefore = requests.length;
  const auditBefore = (await auditEntries()).length;
  const result = await restoreDefaultOrvletPluginMarketplaces({ ...options() });
  assert.deepEqual(result.restored, []);
  assert.equal(requests.length, requestsBefore);
  assert.equal((await auditEntries()).length, auditBefore);
});
