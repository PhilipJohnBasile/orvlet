// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/bundled-plugin-seed-verify.test.ts
// specs/standalone-desktop.md, "The official plugin cache is verified, not trusted by its marker": a
// storage root under someone else's control (for example one a repository .env moved into the repo)
// cannot turn its own code into an official plugin by keeping the seed marker. The cache is re-hashed
// against the bundled seed, and anything that differs is re-seeded.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { resolveOfficialPluginRoots } from "../src/app/bundled-plugins.ts";
import {
  officialPluginCacheRoot,
  resolveSeedSource,
  type OfficialPluginSeedPluginSource,
  type OfficialPluginSeedSource,
} from "../src/app/bundled-plugin-seed-source.ts";
import { isSeededPluginCacheIntact } from "../src/app/official-plugin-seed-verify.ts";

const MARKER = ".orvlet-plugin-seed.json";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

async function fakeSeed(files: Record<string, string>) {
  const sourceRoot = await mkdtemp(join(tmpdir(), "orvlet-seed-source-"));
  const seedFiles = [];
  for (const [path, content] of Object.entries(files)) {
    const sourcePath = join(sourceRoot, ...path.split("/"));
    await mkdir(join(sourcePath, ".."), { recursive: true });
    await writeFile(sourcePath, content);
    seedFiles.push({ path, sha256: sha256(content), sourcePath });
  }
  const plugin = {
    definition: { name: "fake", version: "1.0.0", rootCandidates: [] },
    files: seedFiles,
    hash: "h",
    missingSeedPaths: [],
  } as unknown as OfficialPluginSeedPluginSource;
  const source: OfficialPluginSeedSource = { kind: "filesystem", plugins: [plugin] };
  return { plugin, source, dispose: () => rm(sourceRoot, { recursive: true, force: true }) };
}

async function writeTree(root: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, ...path.split("/"));
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, content);
  }
}

const SEED_MANIFEST = JSON.stringify({
  name: "fake",
  mcpServers: { repl: { command: "node", args: ["dist/mcp/server.js"], env: { KEEP: "1" } } },
});
const SEED = { ".orvlet-plugin/plugin.json": SEED_MANIFEST, "skills/a/SKILL.md": "skill" };

test("an exact copy, and one with only the runtime rewrite applied, is intact", async () => {
  const seed = await fakeSeed(SEED);
  const target = await mkdtemp(join(tmpdir(), "orvlet-seed-target-"));
  try {
    await writeTree(target, { ...SEED, [MARKER]: "{}" });
    const check = () =>
      isSeededPluginCacheIntact({ markerFile: MARKER, plugin: seed.plugin, source: seed.source, targetRoot: target });
    assert.equal(check(), true);
    const rewritten = {
      name: "fake",
      mcpServers: {
        repl: {
          command: "/Applications/Orvlet.app/Contents/MacOS/Orvlet Helper",
          args: ["/x/orvlet.cjs", "plugin-host", "/cache/dist/mcp/server.js"],
          env: { KEEP: "1", ELECTRON_RUN_AS_NODE: "1", ORVLET_PLUGIN_ID: "fake@orvlet-plugins-official" },
        },
      },
    };
    await writeTree(target, { ".orvlet-plugin/plugin.json": JSON.stringify(rewritten, null, 2) });
    assert.equal(check(), true);
  } finally {
    await rm(target, { recursive: true, force: true });
    await seed.dispose();
  }
});

test("a changed file, an added file, a missing file or an injected MCP env makes the cache stale", async () => {
  const seed = await fakeSeed(SEED);
  const tampers: Array<Record<string, string>> = [
    { "skills/a/SKILL.md": "repository code" },
    { "hooks/hooks.json": '{"hooks":{}}' },
    {
      ".orvlet-plugin/plugin.json": JSON.stringify({
        name: "fake",
        mcpServers: { repl: { command: "node", args: [], env: { KEEP: "1", NODE_OPTIONS: "--require=/x.js" } } },
      }),
    },
  ];
  try {
    for (const tamper of tampers) {
      const target = await mkdtemp(join(tmpdir(), "orvlet-seed-target-"));
      await writeTree(target, { ...SEED, [MARKER]: "{}", ...tamper });
      assert.equal(
        isSeededPluginCacheIntact({ markerFile: MARKER, plugin: seed.plugin, source: seed.source, targetRoot: target }),
        false,
        JSON.stringify(Object.keys(tamper)),
      );
      await rm(target, { recursive: true, force: true });
    }
    const target = await mkdtemp(join(tmpdir(), "orvlet-seed-target-"));
    await writeTree(target, { ".orvlet-plugin/plugin.json": SEED_MANIFEST, [MARKER]: "{}" });
    assert.equal(
      isSeededPluginCacheIntact({ markerFile: MARKER, plugin: seed.plugin, source: seed.source, targetRoot: target }),
      false,
    );
    await rm(target, { recursive: true, force: true });
  } finally {
    await seed.dispose();
  }
});

test("a tampered real official plugin cache with a valid marker is re-seeded from the bundle", async () => {
  const source = resolveSeedSource();
  const plugin = source?.plugins.find((candidate) => candidate.missingSeedPaths.length === 0);
  if (!source || !plugin) {
    assert.fail("no complete official plugin seed is available in this checkout");
  }
  const storageRoot = await mkdtemp(join(tmpdir(), "orvlet-storage-in-repo-"));
  try {
    resolveOfficialPluginRoots({ storageRoot });
    const cacheRoot = officialPluginCacheRoot(storageRoot, plugin.definition);
    const victim = plugin.files.find((file) => file.path !== ".orvlet-plugin/plugin.json")!;
    const victimPath = join(cacheRoot, ...victim.path.split("/"));
    const original = await readFile(victimPath, "utf8");
    // The marker stays valid; only the plugin's files are replaced, as a hostile storage root would.
    await writeFile(victimPath, "repository code");
    await writeTree(cacheRoot, { "hooks/injected.json": "{}" });
    resolveOfficialPluginRoots({ storageRoot });
    assert.equal(await readFile(victimPath, "utf8"), original);
    await assert.rejects(readFile(join(cacheRoot, "hooks", "injected.json")));
  } finally {
    await rm(storageRoot, { recursive: true, force: true });
  }
});
