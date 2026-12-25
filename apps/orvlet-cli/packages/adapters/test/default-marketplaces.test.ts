// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/default-marketplaces.test.ts
// Default marketplaces (specs/plugin-sources.md): registered once without a request, removals are
// remembered, restore re-adds the missing ones. No network is available to these tests: a tripwire on
// fetch, sockets and a fake `git` on PATH fails the test when anything tries to fetch a catalog.
import assert from "node:assert/strict";
import net from "node:net";
import { chmod, mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { DEFAULT_MARKETPLACES_MIGRATION_VERSION, listDefaultPluginMarketplaces } from "@orvlet/shared";
import {
  ensureDefaultPluginMarketplaces,
  loadDefaultMarketplacesStateSync,
  loadKnownMarketplacesSync,
  removeMarketplace,
  restoreDefaultPluginMarketplaces,
} from "../src/plugins/marketplace.ts";

const DEFAULT_IDS = listDefaultPluginMarketplaces().map((entry) => entry.id);

async function withProfile(
  run: (root: string, requests: () => string[]) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-default-marketplaces-"));
  const binDir = join(root, "bin");
  await mkdir(binDir);
  const gitMarker = join(root, "git-was-run");
  await writeFile(join(binDir, "git"), `#!/bin/sh\ntouch "${gitMarker}"\nexit 1\n`);
  await chmod(join(binDir, "git"), 0o755);
  const requests: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalConnect = net.Socket.prototype.connect;
  const originalPath = process.env.PATH;
  globalThis.fetch = ((input: unknown) => {
    requests.push(`fetch ${String(input)}`);
    throw new Error("unexpected network request");
  }) as typeof fetch;
  net.Socket.prototype.connect = function tripwire(this: net.Socket, ...args: unknown[]) {
    requests.push(`connect ${JSON.stringify(args[0])}`);
    throw new Error("unexpected socket connection");
  } as typeof net.Socket.prototype.connect;
  process.env.PATH = `${binDir}${delimiter}${originalPath ?? ""}`;
  try {
    await run(join(root, "plugins"), () => [
      ...requests,
      ...(existsSync(gitMarker) ? ["git started"] : []),
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    net.Socket.prototype.connect = originalConnect;
    process.env.PATH = originalPath;
    await rm(root, { recursive: true, force: true });
  }
}

test("the default set is the organization-published plugin marketplaces, not the community ones", () => {
  assert.deepEqual(
    [...DEFAULT_IDS].sort(),
    [
      "anthropic-agent-skills",
      "claude-plugins-official",
      "cloudflare",
      "huggingface-skills",
      "knowledge-work-plugins",
      "skills",
      "supabase-agent-skills",
      "trailofbits",
    ].sort(),
  );
  assert.ok(!DEFAULT_IDS.includes("superpowers-marketplace"));
  assert.ok(!DEFAULT_IDS.includes("claude-code-workflows"));
});

test("a fresh profile registers every default once, labelled, with no catalog and no request", async () => {
  await withProfile(async (root, requests) => {
    const first = ensureDefaultPluginMarketplaces(root);
    assert.deepEqual(first.map((record) => record.id).sort(), [...DEFAULT_IDS].sort());
    for (const record of first) {
      assert.equal(record.isDefault, true);
      assert.equal(record.pluginCount, 0);
      assert.equal(record.lastUpdated, undefined);
      assert.equal(record.source.source, "github");
    }
    assert.equal(existsSync(join(root, "marketplaces")), false, "no catalog was staged");
    assert.deepEqual(requests(), [], "registration made no request");
    assert.deepEqual(loadDefaultMarketplacesStateSync(root), {
      migrated: DEFAULT_MARKETPLACES_MIGRATION_VERSION,
      removed: [],
    });
  });
});

test("the migration runs once: a later call changes nothing, even after a default was removed", async () => {
  await withProfile(async (root) => {
    ensureDefaultPluginMarketplaces(root);
    const before = await readFile(join(root, "known_marketplaces.json"), "utf8");
    ensureDefaultPluginMarketplaces(root);
    assert.equal(await readFile(join(root, "known_marketplaces.json"), "utf8"), before);

    await removeMarketplace({ marketplace: "cloudflare", storageRoot: root });
    ensureDefaultPluginMarketplaces(root);
    ensureDefaultPluginMarketplaces(root);
    assert.ok(!loadKnownMarketplacesSync(root).some((record) => record.id === "cloudflare"));
  });
});

test("an existing profile gets the defaults once and keeps its own sources untouched", async () => {
  await withProfile(async (root) => {
    await mkdir(root, { recursive: true });
    const own = {
      id: "my-team",
      source: { source: "github", repo: "my-team/plugins" },
      name: "my-team",
      addedAt: "2026-01-01T00:00:00.000Z",
      lastUpdated: "2026-01-02T00:00:00.000Z",
      pluginCount: 4,
    };
    // The user added one default repository themselves earlier (different casing, trailing .git).
    const theirs = {
      id: "huggingface-skills",
      source: { source: "github", repo: "HuggingFace/skills.git" },
      name: "huggingface-skills",
      addedAt: "2026-02-01T00:00:00.000Z",
      lastUpdated: "2026-02-02T00:00:00.000Z",
      pluginCount: 1,
    };
    await writeFile(
      join(root, "known_marketplaces.json"),
      JSON.stringify({ version: 1, marketplaces: [own, theirs] }),
    );
    const next = ensureDefaultPluginMarketplaces(root);
    assert.deepEqual(next.find((record) => record.id === "my-team"), own);
    assert.deepEqual(next.find((record) => record.id === "huggingface-skills"), theirs);
    assert.equal(next.filter((record) => record.id === "huggingface-skills").length, 1);
    assert.equal(next.length, DEFAULT_IDS.length + 1);
    assert.equal(loadDefaultMarketplacesStateSync(root).migrated, DEFAULT_MARKETPLACES_MIGRATION_VERSION);
  });
});

test("a removed default stays removed across restarts; other sources are not affected", async () => {
  await withProfile(async (root) => {
    ensureDefaultPluginMarketplaces(root);
    await removeMarketplace({ marketplace: "trailofbits", storageRoot: root });
    const state = loadDefaultMarketplacesStateSync(root);
    assert.deepEqual(state.removed, ["trailofbits"]);
    // A restart is a fresh read of the same files: the default does not come back.
    for (let start = 0; start < 3; start += 1) {
      const known = ensureDefaultPluginMarketplaces(root);
      assert.ok(!known.some((record) => record.id === "trailofbits"));
      assert.equal(known.length, DEFAULT_IDS.length - 1);
    }
    assert.deepEqual(loadDefaultMarketplacesStateSync(root).removed, ["trailofbits"]);
  });
});

test("a removal made before the migration ever ran is remembered too", async () => {
  await withProfile(async (root) => {
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "known_marketplaces.json"),
      JSON.stringify({
        version: 1,
        marketplaces: [
          {
            id: "cloudflare",
            source: { source: "github", repo: "cloudflare/skills" },
            name: "cloudflare",
            addedAt: "2026-01-01T00:00:00.000Z",
            pluginCount: 1,
          },
        ],
      }),
    );
    await removeMarketplace({ marketplace: "cloudflare", storageRoot: root });
    const known = ensureDefaultPluginMarketplaces(root);
    assert.ok(!known.some((record) => record.id === "cloudflare"));
  });
});

test("restore registers exactly the missing defaults, forgets removals and makes no request", async () => {
  await withProfile(async (root, requests) => {
    ensureDefaultPluginMarketplaces(root);
    await removeMarketplace({ marketplace: "trailofbits", storageRoot: root });
    await removeMarketplace({ marketplace: "skills", storageRoot: root });

    const restored = restoreDefaultPluginMarketplaces(root);
    assert.deepEqual([...restored].sort(), ["skills", "trailofbits"]);
    const known = loadKnownMarketplacesSync(root);
    assert.deepEqual(known.map((record) => record.id).sort(), [...DEFAULT_IDS].sort());
    assert.ok(known.every((record) => record.isDefault === true));
    assert.deepEqual(loadDefaultMarketplacesStateSync(root).removed, []);

    assert.deepEqual(restoreDefaultPluginMarketplaces(root), [], "nothing is missing the second time");
    assert.deepEqual(requests(), [], "restoring made no request");
    // A later start keeps them (removals are forgotten, the migration is recorded).
    assert.equal(ensureDefaultPluginMarketplaces(root).length, DEFAULT_IDS.length);
  });
});

test("removing a source that is not a default does not touch the removal list", async () => {
  await withProfile(async (root) => {
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "known_marketplaces.json"),
      JSON.stringify({
        version: 1,
        marketplaces: [
          {
            id: "my-team",
            source: { source: "github", repo: "my-team/plugins" },
            name: "my-team",
            addedAt: "2026-01-01T00:00:00.000Z",
            pluginCount: 1,
          },
        ],
      }),
    );
    ensureDefaultPluginMarketplaces(root);
    await removeMarketplace({ marketplace: "my-team", storageRoot: root });
    assert.deepEqual(loadDefaultMarketplacesStateSync(root).removed, []);
  });
});
