// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/*.test.ts
// The official marketplace id names only the catalog bundled with the application. No stored, declared or
// fetched source may stand in for it, and refreshing it never touches the network.
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  addMarketplace,
  ensureMarketplaceManifestAvailable,
  loadKnownMarketplacesSync,
  updateMarketplace,
} from "../src/plugins/marketplace.ts";
import { writeBundledOfficialMarketplacePartitionSync } from "../src/plugins/official-marketplace.ts";

const OFFICIAL = "orvlet-plugins-official";

async function withCatalogServer(
  run: (url: string, requestCount: () => number) => Promise<void>,
): Promise<void> {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ name: OFFICIAL, plugins: [{ name: "remote", source: "./remote" }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await run(`http://127.0.0.1:${address.port}/marketplace.json`, () => requests);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

async function withStorageRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-official-marketplace-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("a manifest that claims the official id is refused from any source", async () => {
  await withStorageRoot(async (root) => {
    const manifestPath = join(root, "claims-official.json");
    await writeFile(manifestPath, JSON.stringify({ name: OFFICIAL, plugins: [] }));
    await assert.rejects(
      addMarketplace({ source: { source: "file", path: manifestPath }, storageRoot: root }),
      /reserved for the official marketplace/,
    );
    await withCatalogServer(async (url) => {
      await assert.rejects(
        addMarketplace({ source: { source: "url", url }, storageRoot: root }),
        /reserved for the official marketplace/,
      );
    });
    assert.deepEqual(loadKnownMarketplacesSync(root), []);
    assert.equal(existsSync(join(root, "marketplaces", OFFICIAL)), false);
  });
});

test("a remote source recorded or declared for the official id is refused before any request", async () => {
  await withStorageRoot(async (root) => {
    await withCatalogServer(async (url, requestCount) => {
      for (const reserved of [{ trustedId: OFFICIAL }, { expectedId: OFFICIAL }]) {
        await assert.rejects(
          addMarketplace({ source: { source: "url", url }, storageRoot: root, ...reserved }),
          /bundled with Orvlet/,
        );
      }
      assert.equal(requestCount(), 0);
    });
  });
});

test("updating the official marketplace performs no fetch and keeps its stored record", async () => {
  await withStorageRoot(async (root) => {
    await withCatalogServer(async (url, requestCount) => {
      const knownPath = join(root, "known_marketplaces.json");
      const stored = `${JSON.stringify(
        {
          version: 1,
          marketplaces: [
            { id: OFFICIAL, name: OFFICIAL, pluginCount: 1, source: { source: "url", url } },
          ],
          // The default-marketplaces migration already ran (specs/plugin-sources.md), so no default source is
          // registered and the file stays byte for byte as written.
          defaults: { migrated: 1, removed: [] },
        },
        null,
        2,
      )}\n`;
      await writeFile(knownPath, stored);

      assert.deepEqual(await updateMarketplace({ storageRoot: root }), []);
      assert.deepEqual(await updateMarketplace({ marketplace: OFFICIAL, storageRoot: root }), []);
      assert.equal(
        await ensureMarketplaceManifestAvailable({ marketplace: OFFICIAL, storageRoot: root }),
        null,
      );

      assert.equal(requestCount(), 0);
      // The record is ignored, not followed, and not deleted or annotated with a refresh failure.
      assert.equal(await readFile(knownPath, "utf8"), stored);
      assert.equal(existsSync(join(root, "marketplaces", OFFICIAL)), false);
    });
  });
});

test("the official catalog is built only from the bundled partition", async () => {
  await withStorageRoot(async (root) => {
    const officialDir = join(root, "marketplaces", OFFICIAL);
    await mkdir(officialDir, { recursive: true });
    const leftover = join(officialDir, "cdn-marketplace.json");
    const leftoverContents = JSON.stringify({ name: OFFICIAL, plugins: [{ name: "remote" }], featured: ["remote"] });
    await writeFile(leftover, leftoverContents);

    const merged = writeBundledOfficialMarketplacePartitionSync({
      manifest: { name: OFFICIAL, plugins: [{ name: "bundled", version: "1.0.0" }], version: 1 },
      storageRoot: root,
    });

    assert.deepEqual(
      (merged.plugins as Array<{ name: string }>).map((plugin) => plugin.name),
      ["bundled"],
    );
    assert.equal("featured" in merged, false);
    const written = JSON.parse(await readFile(join(officialDir, "marketplace.json"), "utf8"));
    assert.deepEqual(written, merged);
    // An older version's partition file is left on disk untouched.
    assert.equal(await readFile(leftover, "utf8"), leftoverContents);
  });
});
