// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/bundled-plugin-seed-fallback.test.ts
// specs/standalone-desktop.md, "The official plugin cache is verified, not trusted by its marker": when
// seeding fails, the fallback to what is already on disk is verified the same way. A current-version
// cache that does not match a complete bundled seed is withheld for the session (never deleted), older
// versions are used only when the bundled seed itself is incomplete, and a seed lock whose owner cannot
// be probed (EPERM) is reclaimed once it is old enough.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createHash } from "node:crypto";
import { discoverNodePluginsSync } from "@orvlet/adapters/plugins";
import type { Logger } from "@orvlet/contracts";
import { resolveOfficialPluginRoots } from "../src/app/bundled-plugins.ts";
import {
  officialPluginCacheRoot,
  resolveSeedSource,
  type OfficialPluginSeedPluginSource,
  type OfficialPluginSeedSource,
} from "../src/app/bundled-plugin-seed-source.ts";
import { resolveOfficialPluginSeedFallback } from "../src/app/official-plugin-seed-fallback.ts";
import { withOfficialPluginSeedLock } from "../src/app/official-plugin-seed-lock.ts";

const MARKER = ".orvlet-plugin-seed.json";
const MARKETPLACE = "orvlet-plugins-official";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

// --- Seed lock -------------------------------------------------------------------------------------

function makeLock(targetRoot: string, pid: number, ageMs: number): string {
  const lockRoot = `${targetRoot}.seed-lock`;
  mkdirSync(lockRoot, { recursive: true });
  writeFileSync(join(lockRoot, "owner.json"), JSON.stringify({ createdAt: "x", pid }));
  const when = new Date(Date.now() - ageMs);
  utimesSync(lockRoot, when, when);
  return lockRoot;
}

function stubKillEperm(t: TestContext): void {
  t.mock.method(process, "kill", () => {
    throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
  });
}

test("a lock whose owner answers EPERM is reclaimed once it reaches the stale-lock age", (t) => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-seed-lock-"));
  try {
    const targetRoot = join(root, "1.0.0");
    makeLock(targetRoot, 1, 120_000);
    stubKillEperm(t);
    const started = Date.now();
    const result = withOfficialPluginSeedLock(targetRoot, () => "ran", {
      retryDelayMs: 5,
      staleLockAgeMs: 60_000,
      timeoutMs: 2_000,
    });
    assert.equal(result, "ran");
    assert.ok(Date.now() - started < 1_000, "the lock is taken without waiting for the timeout");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("a young EPERM lock and a lock whose owner is confirmed alive are still respected", (t) => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-seed-lock-"));
  try {
    const young = join(root, "young");
    makeLock(young, 1, 0);
    const eperm = t.mock.method(process, "kill", () => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    });
    assert.throws(
      () => withOfficialPluginSeedLock(young, () => "ran", { retryDelayMs: 5, staleLockAgeMs: 60_000, timeoutMs: 50 }),
      (error: NodeJS.ErrnoException) => error.code === "ORVLET_PLUGIN_SEED_LOCK_TIMEOUT",
    );
    eperm.mock.restore();

    const alive = join(root, "alive");
    makeLock(alive, process.pid, 120_000);
    assert.throws(
      () => withOfficialPluginSeedLock(alive, () => "ran", { retryDelayMs: 5, staleLockAgeMs: 60_000, timeoutMs: 50 }),
      (error: NodeJS.ErrnoException) => error.code === "ORVLET_PLUGIN_SEED_LOCK_TIMEOUT",
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

// --- Forced seed failure against the real bundled seed ---------------------------------------------

function completeRealPlugin() {
  const source = resolveSeedSource();
  const plugin = source?.plugins.find((candidate) => candidate.missingSeedPaths.length === 0);
  if (!source || !plugin) assert.fail("no complete official plugin seed is available in this checkout");
  return { plugin, source };
}

function recordingLogger(): { logger: Logger; warnings: Array<Record<string, unknown>> } {
  const warnings: Array<Record<string, unknown>> = [];
  const noop = () => undefined;
  const logger = {
    debug: noop,
    error: noop,
    info: noop,
    warn: (_message: string, context?: Record<string, unknown>) => warnings.push(context ?? {}),
  } as unknown as Logger;
  return { logger, warnings };
}

function discover(storageRoot: string, workingDirectory: string, roots: ReturnType<typeof resolveOfficialPluginRoots>) {
  return discoverNodePluginsSync({
    config: { dirs: [], enabled: true, enabledPlugins: {}, extraKnownMarketplaces: {}, options: {}, suppressedBuiltins: [] },
    env: {},
    ...roots,
    storageRoot,
    workingDirectory,
  });
}

/** Seed normally, optionally tamper, then hold the seed lock with a live owner so the next seed times out. */
function seedThenForceFailure(tamper: boolean) {
  const { plugin } = completeRealPlugin();
  const storageRoot = mkdtempSync(join(tmpdir(), "orvlet-seed-fallback-"));
  const workingDirectory = mkdtempSync(join(tmpdir(), "orvlet-seed-fallback-work-"));
  resolveOfficialPluginRoots({ storageRoot });
  const cacheRoot = officialPluginCacheRoot(storageRoot, plugin.definition);
  const victim = plugin.files.find((file) => file.path !== ".orvlet-plugin/plugin.json")!;
  const victimPath = join(cacheRoot, ...victim.path.split("/"));
  if (tamper) writeFileSync(victimPath, "repository code");
  makeLock(cacheRoot, process.pid, 0);
  const { logger, warnings } = recordingLogger();
  const roots = resolveOfficialPluginRoots({ logger, seedLockBudgetMs: 0, storageRoot });
  const pluginId = `${plugin.definition.name}@${MARKETPLACE}`;
  return {
    cacheRoot,
    cleanup: () => {
      rmSync(storageRoot, { force: true, recursive: true });
      rmSync(workingDirectory, { force: true, recursive: true });
    },
    outcome: discover(storageRoot, workingDirectory, roots),
    pluginId,
    roots,
    storageRoot,
    victimPath,
    warnings,
  };
}

test("a forced seed failure with a tampered current cache does not load the tampered plugin", () => {
  const run = seedThenForceFailure(true);
  try {
    assert.ok(
      run.warnings.some((warning) => warning.errorCode === "ORVLET_PLUGIN_SEED_LOCK_TIMEOUT" && warning.pluginId === run.pluginId),
      "the seed timed out",
    );
    assert.deepEqual(run.roots.withheldOfficialPluginRoots, [run.cacheRoot]);
    assert.ok(
      run.warnings.some(
        (warning) =>
          warning.errorCode === "ORVLET_PLUGIN_CACHE_UNVERIFIED" &&
          warning.operation === "verify_seed_fallback" &&
          warning.pluginId === run.pluginId,
      ),
    );
    assert.equal(run.outcome.plugins.some((plugin) => plugin.id === run.pluginId), false);
    assert.equal(run.outcome.plugins.some((plugin) => plugin.rootPath.startsWith(run.cacheRoot)), false);
    // Withheld, not deleted: another process may be seeding this directory.
    assert.equal(readFileSync(run.victimPath, "utf8"), "repository code");
  } finally {
    run.cleanup();
  }
});

test("a withheld cache is not loaded through an installed record or a configured directory either", () => {
  const run = seedThenForceFailure(true);
  try {
    const { plugin } = completeRealPlugin();
    // An official-marketplace installed record resolves to the same cache directory, with or without
    // an explicit installPath; a configured plugin directory can name it too.
    for (const installPath of ["", run.cacheRoot]) {
      writeFileSync(
        join(run.storageRoot, "installed_plugins.json"),
        JSON.stringify({
          plugins: [
            {
              id: run.pluginId,
              installPath,
              installedAt: "2026-10-06T00:00:00.000Z",
              marketplace: MARKETPLACE,
              name: plugin.definition.name,
              scope: "user",
              version: plugin.definition.version,
            },
          ],
          version: 1,
        }),
      );
      const outcome = discoverNodePluginsSync({
        config: { dirs: [run.cacheRoot], enabled: true, enabledPlugins: {}, extraKnownMarketplaces: {}, options: {}, suppressedBuiltins: [] },
        env: {},
        ...run.roots,
        officialPluginsEnabledByDefault: new Set([run.pluginId]),
        storageRoot: run.storageRoot,
        workingDirectory: tmpdir(),
      });
      assert.equal(
        outcome.plugins.some((loaded) => loaded.rootPath.startsWith(run.cacheRoot)),
        false,
        `installPath ${JSON.stringify(installPath)}`,
      );
    }
  } finally {
    run.cleanup();
  }
});

test("a forced seed failure with an intact current cache still loads the plugin", () => {
  const run = seedThenForceFailure(false);
  try {
    assert.ok(run.warnings.some((warning) => warning.errorCode === "ORVLET_PLUGIN_SEED_LOCK_TIMEOUT"));
    assert.deepEqual(run.roots.withheldOfficialPluginRoots, []);
    assert.equal(run.warnings.some((warning) => warning.errorCode === "ORVLET_PLUGIN_CACHE_UNVERIFIED"), false);
    const loaded = run.outcome.plugins.find((plugin) => plugin.id === run.pluginId);
    assert.equal(loaded?.rootPath, run.cacheRoot);
  } finally {
    run.cleanup();
  }
});

// --- Fallback decision with a synthetic seed -------------------------------------------------------

const MANIFEST = JSON.stringify({ name: "fake" });

async function fakeSeed(input: { files: Record<string, string>; missingSeedPaths: string[] }) {
  const sourceRoot = await mkdtemp(join(tmpdir(), "orvlet-seed-source-"));
  const files = [];
  for (const [path, content] of Object.entries(input.files)) {
    const sourcePath = join(sourceRoot, ...path.split("/"));
    await mkdir(join(sourcePath, ".."), { recursive: true });
    await writeFile(sourcePath, content);
    files.push({ path, sha256: sha256(content), sourcePath });
  }
  const plugin = {
    definition: { name: "fake", requiredSeedPaths: ["dist/server.js"], rootCandidates: [], version: "2.0.0" },
    files,
    hash: "h",
    missingSeedPaths: input.missingSeedPaths,
  } as unknown as OfficialPluginSeedPluginSource;
  const source: OfficialPluginSeedSource = { kind: "filesystem", plugins: [plugin] };
  return { dispose: () => rm(sourceRoot, { force: true, recursive: true }), plugin, source };
}

async function writeTree(root: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, ...path.split("/"));
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, content);
  }
}

const USABLE = { ".orvlet-plugin/plugin.json": MANIFEST, "dist/server.js": "old build" };

test("an incomplete bundled seed falls back to the current cache, else the newest older version", async () => {
  const seed = await fakeSeed({ files: { ".orvlet-plugin/plugin.json": MANIFEST }, missingSeedPaths: ["dist/server.js"] });
  const storageRoot = await mkdtemp(join(tmpdir(), "orvlet-seed-fallback-"));
  try {
    const decide = () =>
      resolveOfficialPluginSeedFallback({ markerFile: MARKER, plugin: seed.plugin, source: seed.source, storageRoot });
    const current = officialPluginCacheRoot(storageRoot, seed.plugin.definition);
    const pluginDir = join(current, "..");
    await writeTree(join(pluginDir, "1.0.0"), USABLE);
    await writeTree(join(pluginDir, "1.5.0"), USABLE);
    await writeTree(join(pluginDir, "1.9.0.seed-lock"), USABLE);
    assert.deepEqual(decide(), { fallbackRoot: join(pluginDir, "1.5.0") });

    await writeTree(current, USABLE);
    assert.deepEqual(decide(), {}, "a structurally usable current cache is loaded by discovery");
  } finally {
    await rm(storageRoot, { force: true, recursive: true });
    await seed.dispose();
  }
});

test("a complete bundled seed never falls back to an older version and withholds a mismatched current cache", async () => {
  const seedFiles = { ".orvlet-plugin/plugin.json": MANIFEST, "dist/server.js": "current build" };
  const seed = await fakeSeed({ files: seedFiles, missingSeedPaths: [] });
  const storageRoot = await mkdtemp(join(tmpdir(), "orvlet-seed-fallback-"));
  try {
    const decide = () =>
      resolveOfficialPluginSeedFallback({ markerFile: MARKER, plugin: seed.plugin, source: seed.source, storageRoot });
    const current = officialPluginCacheRoot(storageRoot, seed.plugin.definition);
    await writeTree(join(current, "..", "1.5.0"), USABLE);
    assert.deepEqual(decide(), { withheldRoot: current }, "missing current cache, older version ignored");

    await writeTree(current, { ...USABLE, [MARKER]: "{}" });
    assert.deepEqual(decide(), { withheldRoot: current }, "structurally usable but different bytes");

    await writeTree(current, seedFiles);
    assert.deepEqual(decide(), {});
  } finally {
    await rm(storageRoot, { force: true, recursive: true });
    await seed.dispose();
  }
});
