// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/plugin-dependencies-row1884.test.ts
// specs/plugin-sources.md, "Plugin dependencies" (row 1884): a plugin's declared dependency installs
// with it (marked as auto-installed); disabling a plugin that an enabled plugin needs is refused with
// the dependent's name; orphaned auto-installed dependencies can be pruned. A local marketplace in an
// isolated home; nothing contacts the network.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import {
  addOrvletPluginMarketplace,
  installOrvletMarketplacePlugin,
  listOrvletPlugins,
  setOrvletPluginEnabled,
  uninstallOrvletMarketplacePlugin,
} from "../src/plugins.ts";
import { pruneOrvletPluginDependencies } from "../src/plugins-mutations.ts";

let home: string;
let workspace: string;
let env: NodeJS.ProcessEnv;
const savedEnv = { ...process.env };

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}
const context = () => ({ env, workingDirectory: workspace });

async function installReviewed(pluginName: string) {
  const options = { marketplace: "dep-market", pluginName, ...context() };
  const preview = await installOrvletMarketplacePlugin(options);
  if (!preview.contentReview) return preview;
  return installOrvletMarketplacePlugin({ ...options, contentReviewId: preview.contentReview.reviewId });
}

before(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-plugin-deps-")));
  workspace = join(home, "project");
  const market = join(home, "market");
  await mkdir(workspace, { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  env = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: process.env.TMPDIR,
    ORVLET_DATA_BASE_DIR: home,
    ORVLET_STORAGE_DIR: join(home, ".orvlet"),
  };
  Object.assign(process.env, env);
  await writeJson(join(market, ".claude-plugin", "marketplace.json"), {
    name: "dep-market",
    owner: { name: "Test" },
    plugins: [
      { name: "app", source: "./plugins/app", version: "1.0.0", dependencies: ["lib"] },
      { name: "lib", source: "./plugins/lib", version: "1.0.0" },
      { name: "solo", source: "./plugins/solo", version: "1.0.0" },
    ],
  });
  for (const name of ["app", "lib", "solo"]) {
    await writeJson(join(market, "plugins", name, ".claude-plugin", "plugin.json"), { name, version: "1.0.0" });
    await writeFile(join(market, "plugins", name, "README.md"), `${name}\n`);
  }
  await addOrvletPluginMarketplace({ source: market, ...context() });
});

after(async () => {
  for (const key of Object.keys(env)) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(home, { recursive: true, force: true });
});

const find = (id: string) => listOrvletPlugins(context()).plugins.find((plugin) => plugin.id === id);
const installedRecords = async () =>
  (JSON.parse(await readFile(join(home, ".orvlet", "cli", "plugins", "installed_plugins.json"), "utf8")) as {
    plugins: { id: string; autoInstalled?: boolean; installPath: string }[];
  }).plugins;

test("installing a plugin installs its dependency, marked auto-installed", async () => {
  const result = await installReviewed("app");
  assert.deepEqual(result.diagnostics, []);
  assert.equal(find("app@dep-market")?.enabled, true);
  assert.equal(find("lib@dep-market")?.enabled, true);
  const records = await installedRecords();
  assert.equal(records.find((record) => record.id === "lib@dep-market")?.autoInstalled, true);
  assert.equal(records.find((record) => record.id === "app@dep-market")?.autoInstalled, undefined);
});

test("disabling a plugin an enabled plugin needs is refused with the dependent's name", async () => {
  await assert.rejects(
    setOrvletPluginEnabled({ ...context(), plugin: "lib@dep-market", enabled: false }),
    /lib@dep-market cannot be disabled: the enabled plugin app@dep-market needs it/u,
  );
  assert.equal(find("lib@dep-market")?.enabled, true);
  // Once the dependent is off, the dependency can be turned off too.
  assert.equal((await setOrvletPluginEnabled({ ...context(), plugin: "app@dep-market", enabled: false })).enabled, false);
  assert.equal((await setOrvletPluginEnabled({ ...context(), plugin: "lib@dep-market", enabled: false })).enabled, false);
  await setOrvletPluginEnabled({ ...context(), plugin: "lib@dep-market", enabled: true });
  await setOrvletPluginEnabled({ ...context(), plugin: "app@dep-market", enabled: true });
});

test("a dependency still needed is not pruned; an orphaned one is, files included", async () => {
  assert.deepEqual((await pruneOrvletPluginDependencies({ ...context(), dryRun: true })).pruned, []);
  const libRecord = (await installedRecords()).find((record) => record.id === "lib@dep-market") 
  assert.equal(existsSync(libRecord.installPath), true);
  await uninstallOrvletMarketplacePlugin({ ...context(), pluginId: "app@dep-market" });
  assert.ok(find("lib@dep-market"), "the dependency stays after its dependent is uninstalled");
  assert.deepEqual((await pruneOrvletPluginDependencies({ ...context(), dryRun: true })).pruned, ["lib@dep-market"]);
  assert.ok(find("lib@dep-market"), "a dry run removes nothing");
  assert.deepEqual((await pruneOrvletPluginDependencies(context())).pruned, ["lib@dep-market"]);
  assert.equal(find("lib@dep-market"), undefined);
  assert.equal(existsSync(libRecord.installPath), false);
});

test("a plugin the user installed explicitly is never pruned", async () => {
  await installReviewed("lib");
  await installReviewed("app");
  const records = await installedRecords();
  assert.equal(records.find((record) => record.id === "lib@dep-market")?.autoInstalled, undefined);
  await uninstallOrvletMarketplacePlugin({ ...context(), pluginId: "app@dep-market" });
  assert.deepEqual((await pruneOrvletPluginDependencies(context())).pruned, []);
  assert.ok(find("lib@dep-market"));
});
