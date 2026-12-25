import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  addMarketplace,
  removeMarketplace,
  listInstalledPluginRecords,
} from "../apps/orvlet-cli/packages/adapters/src/plugins/index.ts";
import { getOrvletPluginsOverview } from "../apps/orvlet-cli/packages/bootstrap/src/plugins.ts";
import { orvletAvailablePluginSummarySchema } from "../packages/shared/src/orvlet-protocol/index.ts";

test("real registered local catalog preserves declared licensing across reload and disappears after source removal", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-plugin-recommendation-"));
  const repository = join(root, "source");
  const storageRoot = join(root, "plugins");
  const userConfigPath = join(root, "config.json");
  await mkdir(join(repository, ".claude-plugin"), { recursive: true });
  await writeFile(userConfigPath, "{}\n");
  await writeFile(
    join(repository, ".claude-plugin", "marketplace.json"),
    JSON.stringify({
      name: "local-recommendation-fixture",
      owner: { name: "Local fixture" },
      plugins: [
        {
          name: "csv-review",
          source: "./",
          strict: false,
          description: "Review spreadsheets and CSV",
          skills: ["./skills/review"],
          license: "MIT",
        },
        { name: "unknown-license", source: "./", strict: false, description: "CSV review" },
        {
          name: "too-long-license",
          source: "./",
          strict: false,
          description: "CSV review",
          license: "x".repeat(513),
        },
      ],
    }),
  );
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (() => {
    fetches++;
    throw new Error("Unexpected network");
  }) as typeof fetch;
  const overview = () =>
    getOrvletPluginsOverview({
      pluginStorageRoot: storageRoot,
      workingDirectory: root,
      userConfigPath,
      env: { HOME: root, ORVLET_DATA_BASE_DIR: root, ORVLET_STORAGE_DIR: join(root, "storage") },
    });
  try {
    assert.equal(
      overview().availablePlugins.some(
        (plugin) => plugin.marketplace === "local-recommendation-fixture",
      ),
      false,
    );
    const registered = await addMarketplace({
      source: { source: "directory", path: repository },
      storageRoot,
    });
    const first = overview().availablePlugins.filter(
      (plugin) => plugin.marketplace === registered.id,
    );
    assert.equal(first.length, 3);
    assert.equal(first.find((plugin) => plugin.name === "csv-review")?.license, "MIT");
    assert.equal(first.find((plugin) => plugin.name === "unknown-license")?.license, undefined);
    assert.equal(first.find((plugin) => plugin.name === "too-long-license")?.license, undefined);
    assert.deepEqual(first.find((plugin) => plugin.name === "csv-review")?.componentTypes, [
      "skill",
    ]);
    assert.deepEqual(
      overview().availablePlugins.filter((plugin) => plugin.marketplace === registered.id),
      first,
    );
    assert.equal(listInstalledPluginRecords(storageRoot).length, 0);
    await removeMarketplace({ marketplace: registered.id, storageRoot });
    assert.equal(
      overview().availablePlugins.some((plugin) => plugin.marketplace === registered.id),
      false,
    );
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(root, { recursive: true, force: true });
  }
});

test("available-plugin protocol accepts absent/declarative license but rejects an oversized declaration", () => {
  const input = { id: "review@fixture", name: "review", marketplace: "fixture", installed: false };
  assert.equal(orvletAvailablePluginSummarySchema.parse(input).license, undefined);
  assert.equal(
    orvletAvailablePluginSummarySchema.parse({ ...input, license: "Apache-2.0" }).license,
    "Apache-2.0",
  );
  assert.equal(
    orvletAvailablePluginSummarySchema.safeParse({ ...input, license: "x".repeat(513) }).success,
    false,
  );
});
