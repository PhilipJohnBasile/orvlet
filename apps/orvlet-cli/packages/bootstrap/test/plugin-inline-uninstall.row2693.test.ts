// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/plugin-inline-uninstall.row2693.test.ts
// specs/plugin-bundles.md (row 2693): a plugin installed from a signed bundle is an inline user plugin
// under ~/.orvlet/plugins and its plugins.dirs entry. Settings → Plugins → Remove must delete the
// directory, the config entry and the plugin data, exactly like a marketplace plugin.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { listOrvletPlugins, uninstallOrvletMarketplacePlugin } from "../src/plugins.ts";

let home: string;
let workspace: string;
const savedEnv = { ...process.env };
let env: NodeJS.ProcessEnv;

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

before(async () => {
  home = await mkdtemp(join(tmpdir(), "orvlet-inline-uninstall-"));
  workspace = join(home, "project");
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
});

after(async () => {
  for (const key of Object.keys(env)) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(home, { recursive: true, force: true });
});

test("uninstalling an inline user plugin removes its directory and plugins.dirs entry", async () => {
  const pluginRoot = join(home, ".orvlet", "plugins", "share-demo");
  await writeJson(join(pluginRoot, ".claude-plugin", "plugin.json"), {
    name: "share-demo",
    version: "1.0.0",
    description: "Synthetic inline plugin",
  });
  await mkdir(join(pluginRoot, "commands"), { recursive: true });
  await writeFile(join(pluginRoot, "commands", "say-hello.md"), "Say hello.\n");
  await writeJson(join(home, ".orvlet", "cli", "config.json"), {
    plugins: { dirs: [pluginRoot], enabledPlugins: { "share-demo@inline": true } },
  });
  const beforeIds = listOrvletPlugins({ env, workingDirectory: workspace }).plugins.map((plugin) => plugin.id);
  assert.ok(beforeIds.includes("share-demo@inline"), beforeIds.join(", "));

  const removed = await uninstallOrvletMarketplacePlugin({
    env,
    workingDirectory: workspace,
    pluginId: "share-demo@inline",
  });

  assert.equal(removed?.id, "share-demo@inline");
  assert.equal(existsSync(pluginRoot), false, "the plugin directory is gone");
  const afterIds = listOrvletPlugins({ env, workingDirectory: workspace }).plugins.map((plugin) => plugin.id);
  assert.equal(afterIds.includes("share-demo@inline"), false, afterIds.join(", "));
  const config = JSON.parse(await readFile(join(home, ".orvlet", "cli", "config.json"), "utf8")) as {
    plugins?: { dirs?: string[]; enabledPlugins?: Record<string, boolean> };
  };
  assert.deepEqual(config.plugins?.dirs, [], "the plugins.dirs entry is gone");
  assert.equal(config.plugins?.enabledPlugins?.["share-demo@inline"], undefined, "the enabled flag is gone");
});
