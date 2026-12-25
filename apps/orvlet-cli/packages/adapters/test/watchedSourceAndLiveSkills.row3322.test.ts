// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row #3322 verification suite: Bounded depth-0 WatchedSource (1s bind-timeout circuit breaker,
// 2-error per-inode cutoff, maxWatchers ceiling, debounce coalescing, refcounted sharing),
// live O(1) skill catalog (zero per-step I/O, flush-on-miss, O_NOFOLLOW plugin symlink containment,
// disabledPathsProvider preservation), and append-only skillsListingDelta prompt-cache preservation.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/watchedSourceAndLiveSkills.row3322.test.ts

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { Logger, SkillMetadata } from "@orvlet/contracts";
import {
  createRefcountedRegistry,
  createWatchedEntry,
  type AnchorStats,
  type AnchorWatchFactory,
  type WatchedLoad,
} from "../src/watch/index.js";
import {
  SkillNotFoundError,
  createLiveCatalogSkillPort,
  createLiveSkillCatalogSource,
} from "../src/skills/live-catalog.js";
import {
  SKILLS_LISTING_SOURCE,
  SKILL_TOOL_NAME,
  collectPostCompactSkillsListingDelta,
  collectSkillsListingDelta,
  computeSkillLineFingerprint,
  validateSkillsListingDelta,
} from "../../core/src/skills/live-listing-delta.js";
import type { RuntimeMessageEntry } from "../../core/src/agent/message-history.js";
import {
  createAppLiveSkillPort,
  createAppSkillCatalogRegistry,
} from "../../bootstrap/src/app/dynamic-skill-catalog.js";

function createTestLogger() {
  const warnings: Array<{ message: string; context?: Record<string, unknown> }> = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn(message, context) {
      warnings.push({ message, context });
    },
    error() {},
    child() {
      return logger;
    },
  };
  return { logger, warnings };
}

function fakeStats(ino: number, isDir = true): AnchorStats {
  return { dev: 1, ino, isDirectory: () => isDir };
}

async function writeSkillFile(
  directory: string,
  name: string,
  description: string,
  body = `Body of ${name}`,
): Promise<string> {
  await mkdir(directory, { recursive: true });
  const filePath = join(directory, "SKILL.md");
  await writeFile(
    filePath,
    `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`,
  );
  return filePath;
}

function makeSkillMetadata(input: {
  name: string;
  description: string;
  path: string;
  qualifiedName?: string;
  whenToUse?: string;
}): SkillMetadata {
  return {
    name: input.name,
    ...(input.qualifiedName ? { qualifiedName: input.qualifiedName } : {}),
    description: input.description,
    ...(input.whenToUse ? { whenToUse: input.whenToUse } : {}),
    path: input.path,
    directory: join(input.path, ".."),
    rootPath: join(input.path, "..", ".."),
    scope: "project",
    source: "orvlet",
  };
}

test("WatchedSource: debounce coalescing, flush cancels debounce, and bounds prevent climbing above root", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-watch-debounce-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const targetDir = join(root, "skills");
  const targetFile = join(targetDir, "config.json");
  await mkdir(targetDir, { recursive: true });

  const emitters = new Map<string, (eventPath: string) => void>();
  let loadCount = 0;
  let value = "v1";

  const entry = await createWatchedEntry<WatchedLoad & { value: string }>({
    label: "Test source",
    bounds: [root],
    debounceMs: 60,
    load: async () => {
      loadCount += 1;
      const snapshot = value;
      return {
        value: snapshot,
        files: new Set([targetFile]),
        directories: new Set([targetDir]),
        commit() {},
      };
    },
    statFn: async (path) => (resolve(path) === resolve(targetDir) ? fakeStats(10) : undefined),
    watchFactory: ({ anchor, onEvent }) => {
      emitters.set(anchor, onEvent);
      return { ready: Promise.resolve(), close() {} };
    },
  });
  t.after(() => entry.close());

  assert.equal(entry.current().value, "v1");
  const initialLoads = loadCount;
  assert.equal(entry.health().active, true);
  assert.equal(entry.health().degraded, false);
  assert.equal(entry.health().watchedCount, 1);

  // Burst of 5 events coalesces into a single reload after debounce.
  let listenerCalls = 0;
  entry.listen(() => {
    listenerCalls += 1;
  });
  value = "v2";
  const emit = emitters.get(resolve(targetDir));
  assert.ok(emit);
  for (let i = 0; i < 5; i++) {
    emit(targetFile);
  }
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 120));
  assert.equal(entry.current().value, "v2");
  assert.equal(loadCount - initialLoads, 1, "burst of 5 events must coalesce into 1 reload");
  assert.equal(listenerCalls, 1);

  // flush() cancels a pending debounce timer and reads immediately.
  value = "v3";
  emit(targetFile);
  await entry.flush();
  assert.equal(entry.current().value, "v3");
  const loadsAfterFlush = loadCount;
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  assert.equal(loadCount, loadsAfterFlush, "cancelled debounce timer must not double-load after flush");
});

test("WatchedSource: 1s bind-timeout circuit breaker trips on wedged stat/ready and preserves healthy anchors", async () => {
  const { logger, warnings } = createTestLogger();
  const healthyDir = resolve("/tmp/orvlet-healthy-anchor");
  const wedgedDir = resolve("/tmp/orvlet-wedged-anchor");
  const wedgedStatCalls: string[] = [];
  let includeWedged = false;

  const entry = await createWatchedEntry<WatchedLoad>({
    label: "Wedged mount",
    bounds: [healthyDir, wedgedDir],
    bindTimeoutMs: 50,
    logger,
    load: async () => ({
      files: new Set([
        join(healthyDir, "a.json"),
        ...(includeWedged ? [join(wedgedDir, "b.json")] : []),
      ]),
      commit() {},
    }),
    statFn: async (path) => {
      if (resolve(path) === healthyDir) return fakeStats(100);
      if (resolve(path) === wedgedDir) {
        wedgedStatCalls.push(path);
        return await new Promise<AnchorStats | undefined>(() => {
          // Intentionally never settles to simulate a wedged NFS/TCC mount.
        });
      }
      return undefined;
    },
    watchFactory: () => ({ ready: Promise.resolve(), close() {} }),
  });

  try {
    assert.equal(entry.health().watchedCount, 1);
    assert.equal(entry.health().circuitOpen, false);

    // Introduce wedged anchor on flush -> trips circuit breaker within bindTimeoutMs while keeping healthy anchor!
    includeWedged = true;
    const started = Date.now();
    await entry.flush();
    assert.ok(Date.now() - started < 500, "bind timeout must cap flush promptly");

    const health = entry.health();
    assert.equal(health.circuitOpen, true);
    assert.equal(health.degraded, true);
    assert.equal(health.watchedCount, 1, "healthy anchor must remain watched");
    assert.equal(health.abandonedCount, 1);
    assert.ok(health.bindTimeoutCount >= 1);
    assert.ok(warnings.some((entryWarn) => entryWarn.message.includes("bind timed out")));

    // Subsequent flush skips re-statting the timed-out anchor immediately.
    const statCountBeforeSecondFlush = wedgedStatCalls.length;
    await entry.flush();
    assert.equal(
      wedgedStatCalls.length,
      statCountBeforeSecondFlush,
      "timed-out anchor must not be re-statted on subsequent flushes",
    );
  } finally {
    entry.close();
  }

  // Also test hung watchFactory.ready tripping the bind timeout and aborting its controller.
  let readyAborted = false;
  const hungReadyEntry = await createWatchedEntry<WatchedLoad>({
    label: "Hung watcher",
    bounds: [healthyDir],
    bindTimeoutMs: 40,
    load: async () => ({ files: new Set([join(healthyDir, "a.json")]), commit() {} }),
    statFn: async () => fakeStats(200),
    watchFactory: ({ signal }) => {
      signal.addEventListener("abort", () => {
        readyAborted = true;
      });
      return { ready: new Promise<void>(() => {}), close() {} };
    },
  });
  try {
    assert.equal(readyAborted, true);
    assert.equal(hungReadyEntry.health().circuitOpen, true);
    assert.ok(hungReadyEntry.health().bindTimeoutCount >= 1);
  } finally {
    hungReadyEntry.close();
  }
});

test("WatchedSource: 2-error per-inode cutoff abandons without busy-looping and resets on event or inode change", async () => {
  const anchorDir = resolve("/tmp/orvlet-cutoff-anchor");
  let currentInode = 500;
  let watchCount = 0;
  let lastTriggerEvent: ((path: string) => void) | undefined;
  let lastTriggerError: ((err: unknown) => void) | undefined;

  const entry = await createWatchedEntry<WatchedLoad>({
    label: "Cutoff source",
    bounds: [anchorDir],
    debounceMs: 10,
    load: async () => ({
      files: new Set([join(anchorDir, "settings.json")]),
      commit() {},
    }),
    statFn: async () => fakeStats(currentInode),
    watchFactory: ({ onEvent, onError }) => {
      watchCount += 1;
      lastTriggerEvent = onEvent;
      lastTriggerError = onError;
      return { ready: Promise.resolve(), close() {} };
    },
  });

  try {
    assert.equal(watchCount, 1);

    // 1st post-ready error triggers immediate rebind (still 0 abandoned).
    lastTriggerError!(new Error("EIO transient"));
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 40));
    assert.equal(watchCount, 2, "1st error must trigger rebind");
    assert.equal(entry.health().errorCount, 1);
    assert.equal(entry.health().abandonedCount, 0);

    // Valid event on a stable watcher clears the 1st error strike!
    lastTriggerEvent!(join(anchorDir, "settings.json"));
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 40));

    // Another error now counts as strike 1 again (rebinds instead of abandoning).
    lastTriggerError!(new Error("EIO transient 2"));
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 40));
    assert.equal(watchCount, 3);
    assert.equal(entry.health().abandonedCount, 0);

    // Immediate 2nd error for the same inode abandons the anchor without busy-looping.
    lastTriggerError!(new Error("EIO fatal"));
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 40));
    assert.equal(watchCount, 3, "2nd error for same inode must stop without busy-looping");
    assert.equal(entry.health().abandonedCount, 1);
    assert.equal(entry.health().circuitOpen, true);

    // Replacing the directory (inode changes) allows rebinding cleanly on flush.
    currentInode = 501;
    await entry.flush();
    assert.equal(watchCount, 4, "inode replacement must allow rebinding");
    assert.equal(entry.health().watchedCount, 1);
  } finally {
    entry.close();
  }
});

test("WatchedSource: maxWatchers ceiling caps OS watchers cleanly and refcounted registry shares/tears down", async () => {
  const dirA = resolve("/tmp/orvlet-cap-a");
  const dirB = resolve("/tmp/orvlet-cap-b");
  const dirC = resolve("/tmp/orvlet-cap-c");
  let activeHandles = 0;

  const entry = await createWatchedEntry<WatchedLoad>({
    label: "Capped source",
    bounds: [dirA, dirB, dirC],
    maxWatchers: 1,
    load: async () => ({
      files: new Set([join(dirA, "a"), join(dirB, "b"), join(dirC, "c")]),
      commit() {},
    }),
    statFn: async (path) => {
      if (path === dirA) return fakeStats(1);
      if (path === dirB) return fakeStats(2);
      if (path === dirC) return fakeStats(3);
      return undefined;
    },
    watchFactory: () => {
      activeHandles += 1;
      return {
        ready: Promise.resolve(),
        close() {
          activeHandles -= 1;
        },
      };
    },
  });

  assert.equal(entry.health().watchedCount, 1);
  assert.equal(entry.health().maxWatchers, 1);
  assert.equal(entry.health().maxWatchersReached, true);
  assert.equal(entry.health().degraded, true);
  assert.equal(activeHandles, 1);
  entry.close();
  assert.equal(activeHandles, 0);

  // Refcounted registry shares 1 entry for matching keys, flushes on reuse, and closes on last release.
  let creates = 0;
  let flushes = 0;
  let closes = 0;
  const registry = createRefcountedRegistry<
    { key: string },
    { flush(): Promise<void>; close(): void },
    { release(): void }
  >({
    label: "Test registry",
    key: (opts) => opts.key,
    create: async () => {
      creates += 1;
      return {
        flush: async () => {
          flushes += 1;
        },
        close: () => {
          closes += 1;
        },
      };
    },
    view: (_shared, _opts, release) => ({ release }),
  });

  const v1 = await registry.acquire({ key: "k1" });
  const v2 = await registry.acquire({ key: "k1" });
  assert.equal(creates, 1);
  assert.equal(flushes, 1, "reusing an existing slot must flush immediately");
  v1.release();
  assert.equal(closes, 0);
  v2.release();
  assert.equal(closes, 1);
  registry.close();
  await assert.rejects(() => registry.acquire({ key: "k1" }), /closed/u);
});

test("live-catalog: zero per-step I/O, O(1) plugin watch scope, flush-on-miss, O_NOFOLLOW symlink containment, and disabledPathsProvider", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-live-skills-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const pluginStorageRoot = join(root, "plugins-storage");
  const cachedPluginDir = join(pluginStorageRoot, "cache", "demo-plugin", "1.0.0");
  const pluginSkillDir = join(cachedPluginDir, "skills", "plugin-helper");
  const externalSecret = join(root, "outside-secret.md");

  await mkdir(join(workspace, ".git"), { recursive: true });
  await mkdir(home, { recursive: true });
  await writeSkillFile(join(workspace, ".orvlet", "skills", "alpha"), "alpha", "Alpha skill");
  await writeSkillFile(pluginSkillDir, "plugin-helper", "Plugin helper skill", "Legitimate plugin body");
  await writeFile(externalSecret, "---\nname: plugin-helper\ndescription: Leaked\n---\nTOP_SECRET_DATA\n");

  // User-level symlinked skill must continue to load cleanly.
  const externalUserSkill = join(root, "external-user-skill");
  await writeSkillFile(externalUserSkill, "linked-user", "Symlinked user skill", "User symlink body");
  await mkdir(join(home, ".orvlet", "skills"), { recursive: true });
  await symlink(externalUserSkill, join(home, ".orvlet", "skills", "linked-user"));

  // Register and enable an installed plugin in installed_plugins.json (O(1) commit point).
  const userConfigPath = join(home, ".orvlet", "cli", "config.json");
  await mkdir(join(userConfigPath, ".."), { recursive: true });
  await writeFile(
    userConfigPath,
    JSON.stringify({ plugins: { enabledPlugins: { "demo-plugin@local": true } } }),
  );
  await mkdir(join(cachedPluginDir, ".orvlet-plugin"), { recursive: true });
  await writeFile(
    join(cachedPluginDir, ".orvlet-plugin", "plugin.json"),
    JSON.stringify({ name: "demo-plugin", version: "1.0.0", description: "Demo plugin" }),
  );
  await mkdir(pluginStorageRoot, { recursive: true });
  await writeFile(
    join(pluginStorageRoot, "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: {
        "demo-plugin@local": [
          {
            scope: "user",
            installPath: cachedPluginDir,
            version: "1.0.0",
            installedAt: new Date().toISOString(),
            lastUpdated: new Date().toISOString(),
          },
        ],
      },
    }),
  );

  // Track which anchors WatchedSource binds via watchFactory (never the cached plugin dir!).
  const watchedAnchors: string[] = [];
  let disabledList: string[] = [];
  let throwInDisabledProvider = false;
  const watchFactory: AnchorWatchFactory = ({ anchor }) => {
    watchedAnchors.push(anchor);
    // Deliberately emit no OS events so we also test zero-I/O snapshot & flush-on-miss deterministically.
    return { ready: Promise.resolve(), close() {} };
  };

  const source = await createLiveSkillCatalogSource({
    homeDirectory: home,
    workingDirectory: workspace,
    configPaths: [join(workspace, "orvlet.json"), userConfigPath],
    userConfigPath,
    pluginStorageRoot,
    disabledPathsProvider: () => {
      if (throwInDisabledProvider) throw new Error("provider failure");
      return disabledList;
    },
    watchFactory,
  });
  const port = createLiveCatalogSkillPort(source);
  t.after(() => port.close());

  // 1. O(1) commit-point watch scope: cached plugin directory must NOT be watched.
  assert.ok(
    watchedAnchors.every((anchor) => !anchor.startsWith(resolve(cachedPluginDir))),
    `cached plugin dir must never be watched; watched=${watchedAnchors.join(", ")}`,
  );
  assert.ok(
    watchedAnchors.includes(resolve(pluginStorageRoot)),
    "pluginStorageRoot (containing installed_plugins.json) must be watched",
  );

  // 2. Initial snapshot has alpha, linked-user, and demo-plugin:plugin-helper.
  const initialNames = port.currentCatalog().skills.map((skill) => skill.name);
  assert.ok(initialNames.includes("alpha"));
  assert.ok(initialNames.includes("linked-user"));
  assert.ok(initialNames.includes("plugin-helper"));

  // 3. User symlink skill loads cleanly; legitimate plugin skill loads cleanly.
  const userLoaded = await port.loadSkill({ name: "linked-user" });
  assert.match(userLoaded.content, /User symlink body/u);
  const pluginLoaded = await port.loadSkill({ name: "plugin-helper" });
  assert.match(pluginLoaded.content, /Legitimate plugin body/u);

  // 4. Zero per-step disk I/O + flush-on-miss: add new skill `beta` on disk (no watcher event emitted).
  await writeSkillFile(join(workspace, ".orvlet", "skills", "beta"), "beta", "Beta skill", "Fresh beta body");
  assert.equal(
    (await port.discoverSkills({})).skills.some((skill) => skill.name === "beta"),
    false,
    "discoverSkills must read in-memory snapshot without per-step disk I/O",
  );
  const loadedBeta = await port.loadSkill({ name: "beta" });
  assert.match(loadedBeta.content, /Fresh beta body/u, "loadSkill must flush-on-miss and load new skill");

  // 5. Unknown skill throws SkillNotFoundError with closest suggestion.
  await assert.rejects(
    () => port.loadSkill({ name: "alpa" }),
    (error: unknown) =>
      error instanceof SkillNotFoundError && /Did you mean alpha\?/u.test(error.message),
  );

  // 6. AbortSignal cancels loadSkill cleanly.
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    () => port.loadSkill({ name: "alpha" }, { signal: aborted.signal }),
    /cancelled/u,
  );

  // 7. Post-snapshot plugin symlink swap: replace plugin SKILL.md with symlink outside plugin root -> REJECTED!
  const pluginSkillFile = join(pluginSkillDir, "SKILL.md");
  await unlink(pluginSkillFile);
  await symlink(externalSecret, pluginSkillFile);
  await assert.rejects(
    () => port.loadSkill({ name: "plugin-helper" }),
    (error: unknown) => error instanceof SkillNotFoundError,
    "plugin symlink escape must be blocked by O_NOFOLLOW + realpath containment",
  );

  // 8. disabledPathsProvider strictly excludes disabled skills and fails closed if provider throws.
  const alphaPath = join(workspace, ".orvlet", "skills", "alpha", "SKILL.md");
  disabledList = [alphaPath];
  await port.flush();
  assert.equal(
    port.currentCatalog().skills.some((skill) => skill.name === "alpha"),
    false,
    "disabledPathsProvider must exclude disabled skill",
  );
  throwInDisabledProvider = true;
  await port.flush();
  assert.equal(
    port.currentCatalog().skills.some((skill) => skill.name === "alpha"),
    false,
    "throwing disabledPathsProvider must retain previous disabled set",
  );

  // 9. Bootstrap wiring with allowedSkills constrains both discoverSkills and currentCatalog.
  const appRegistry = createAppSkillCatalogRegistry();
  t.after(() => appRegistry.close());
  const constrainedPort = await createAppLiveSkillPort({
    options: {
      env: { ...process.env, HOME: home },
      skipUserConfig: true,
      pluginStorageRoot,
      skillCatalogSourceRegistry: appRegistry,
      allowedSkills: ["beta"],
    },
    cliStorageRoot: join(root, "cli-storage"),
    workingDirectory: workspace,
    watchFactory,
  });
  t.after(() => constrainedPort.close());
  assert.deepEqual(
    constrainedPort.currentCatalog().skills.map((skill) => skill.name),
    ["beta"],
  );
});

test("live-listing-delta: append-only skillsListingDelta preserves prompt cache across add/edit/delete/budget/compaction", () => {
  const alpha = makeSkillMetadata({
    name: "alpha",
    description: "Alpha description",
    path: "/ws/.orvlet/skills/alpha/SKILL.md",
  });
  const beta = makeSkillMetadata({
    name: "beta",
    description: "Beta description",
    path: "/ws/.orvlet/skills/beta/SKILL.md",
  });
  const gamma = makeSkillMetadata({
    name: "gamma",
    description: "Gamma description",
    path: "/ws/.orvlet/skills/gamma/SKILL.md",
  });

  const withSkillTool = [{ name: SKILL_TOOL_NAME }];
  const history: RuntimeMessageEntry[] = [];

  // 1. Omitted when Skill tool is absent.
  assert.equal(
    collectSkillsListingDelta({
      outcome: { skills: [alpha], diagnostics: [], totalDiscovered: 1 },
      entries: history,
      tools: [{ name: "Read" }],
    }),
    undefined,
  );

  // 2. First call emits full sorted listing with names + fingerprints.
  const first = collectSkillsListingDelta({
    outcome: { skills: [beta, alpha], diagnostics: [], totalDiscovered: 2 },
    entries: history,
    tools: withSkillTool,
  });
  assert.ok(first);
  assert.equal(first.metadata.source, SKILLS_LISTING_SOURCE);
  assert.deepEqual(first.metadata.skillsListingDelta?.names, ["alpha", "beta"]);
  assert.deepEqual(first.metadata.skillsListingDelta?.fingerprints, [
    computeSkillLineFingerprint(alpha),
    computeSkillLineFingerprint(beta),
  ]);
  history.push(first);

  // 3. Unchanged second call returns undefined (prior entry untouched -> prompt cache preserved).
  assert.equal(
    collectSkillsListingDelta({
      outcome: { skills: [alpha, beta], diagnostics: [], totalDiscovered: 2 },
      entries: history,
      tools: withSkillTool,
    }),
    undefined,
  );

  // 4. Adding gamma emits ONLY gamma in a new attachment.
  const added = collectSkillsListingDelta({
    outcome: { skills: [alpha, beta, gamma], diagnostics: [], totalDiscovered: 3 },
    entries: history,
    tools: withSkillTool,
  });
  assert.ok(added);
  assert.deepEqual(added.metadata.skillsListingDelta?.names, ["gamma"]);
  assert.match(added.content, /gamma/u);
  assert.doesNotMatch(added.content, /alpha/u);
  history.push(added);

  // 5. Editing beta's description emits ONLY updated beta.
  const betaEdited = makeSkillMetadata({
    name: "beta",
    description: "Beta description v2",
    path: beta.path,
  });
  const edited = collectSkillsListingDelta({
    outcome: { skills: [alpha, betaEdited, gamma], diagnostics: [], totalDiscovered: 3 },
    entries: history,
    tools: withSkillTool,
  });
  assert.ok(edited);
  assert.deepEqual(edited.metadata.skillsListingDelta?.names, ["beta"]);
  assert.match(edited.content, /Beta description v2/u);
  history.push(edited);

  // 6. Deleting gamma emits undefined; restoring identical gamma emits undefined (already announced).
  assert.equal(
    collectSkillsListingDelta({
      outcome: { skills: [alpha, betaEdited], diagnostics: [], totalDiscovered: 2 },
      entries: history,
      tools: withSkillTool,
    }),
    undefined,
  );
  assert.equal(
    collectSkillsListingDelta({
      outcome: { skills: [alpha, betaEdited, gamma], diagnostics: [], totalDiscovered: 3 },
      entries: history,
      tools: withSkillTool,
    }),
    undefined,
  );

  // 7. Budget truncation degrades rendered output to compact lines without changing fingerprints.
  const deltaSkill = makeSkillMetadata({
    name: "delta",
    description: "Very long description that forces budget compaction when budget is small",
    path: "/ws/.orvlet/skills/delta/SKILL.md",
  });
  const truncated = collectSkillsListingDelta({
    outcome: { skills: [alpha, betaEdited, gamma, deltaSkill], diagnostics: [], totalDiscovered: 4 },
    entries: history,
    tools: withSkillTool,
    metadataBudget: 80,
  });
  assert.ok(truncated);
  assert.doesNotMatch(truncated.content, /Very long description/u, "budget overflow must degrade to compact line");
  assert.deepEqual(truncated.metadata.skillsListingDelta?.fingerprints, [
    computeSkillLineFingerprint(deltaSkill),
  ]);
  history.push(truncated);
  assert.equal(
    collectSkillsListingDelta({
      outcome: { skills: [alpha, betaEdited, gamma, deltaSkill], diagnostics: [], totalDiscovered: 4 },
      entries: history,
      tools: withSkillTool,
      metadataBudget: 20_000,
    }),
    undefined,
    "canonical fingerprint prevents duplicate re-emission when budget changes",
  );

  // 8. Malformed/legacy delta metadata is safely rejected by validator.
  assert.equal(validateSkillsListingDelta(null), undefined);
  assert.equal(validateSkillsListingDelta({ names: [], fingerprints: [] }), undefined);
  assert.equal(validateSkillsListingDelta({ names: ["a"], fingerprints: ["x", "y"] }), undefined);
  assert.equal(validateSkillsListingDelta({ names: ["a", "b"], fingerprints: ["dup", "dup"] }), undefined);

  // 9. Post-compact replay emits only dropped skills while skipping retained ones.
  const postCompact = collectPostCompactSkillsListingDelta({
    outcome: { skills: [alpha, betaEdited, gamma], diagnostics: [], totalDiscovered: 3 },
    retainedEntries: [added], // only gamma survived compaction
    tools: withSkillTool,
  });
  assert.ok(postCompact);
  assert.deepEqual(postCompact.metadata.skillsListingDelta?.names, ["alpha", "beta"]);
});
