// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/plugin-suggested-for-folder-row1893.test.ts
// specs/plugin-recommendations.md, "Suggested for this folder" (row 1893): the plugins overview marks
// the available plugins whose declared relevance signals match the workspace folder, and the marks
// pass the protocol schema. A local marketplace and a real folder in an isolated home.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { orvletAvailablePluginSummarySchema } from "@orvlet/shared";
import { addOrvletPluginMarketplace, getOrvletPluginsOverview } from "../src/plugins.ts";

let home: string;
let infra: string;
let plain: string;
let env: NodeJS.ProcessEnv;
const savedEnv = { ...process.env };

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

before(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-suggested-")));
  infra = join(home, "infra-project");
  plain = join(home, "plain-project");
  await mkdir(join(infra, "terraform"), { recursive: true });
  await writeFile(join(infra, "terraform", "main.tf"), "");
  await mkdir(plain, { recursive: true });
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
  const market = join(home, "market");
  await writeJson(join(market, ".claude-plugin", "marketplace.json"), {
    name: "relevant",
    owner: { name: "Test" },
    plugins: [
      { name: "tf-helper", source: "./plugins/tf-helper", version: "1.0.0", relevance: { filePatterns: ["**/*.tf"], cliTools: ["terraform"] } },
      { name: "py-helper", source: "./plugins/py-helper", version: "1.0.0", relevance: { filePatterns: ["**/*.py"] } },
      { name: "generic", source: "./plugins/generic", version: "1.0.0" },
    ],
  });
  for (const name of ["tf-helper", "py-helper", "generic"]) {
    await writeJson(join(market, "plugins", name, ".claude-plugin", "plugin.json"), { name, version: "1.0.0" });
  }
  await addOrvletPluginMarketplace({ source: market, env, workingDirectory: infra });
});

after(async () => {
  for (const key of Object.keys(env)) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(home, { recursive: true, force: true });
});

const suggestions = (workingDirectory: string) =>
  Object.fromEntries(
    getOrvletPluginsOverview({ env, workingDirectory }).availablePlugins
      .filter((plugin) => plugin.marketplace === "relevant")
      .map((plugin) => [plugin.name, plugin.suggestedForFolder]),
  );

test("only the plugins whose signals match this folder are marked, with their reasons", () => {
  assert.deepEqual(suggestions(infra), {
    "tf-helper": ["has files matching **/*.tf"],
    "py-helper": undefined,
    generic: undefined,
  });
});

test("another folder gets its own suggestions", () => {
  assert.deepEqual(suggestions(plain), { "tf-helper": undefined, "py-helper": undefined, generic: undefined });
});

test("the overview entries pass the protocol schema", () => {
  const overview = getOrvletPluginsOverview({ env, workingDirectory: infra });
  const marked = overview.availablePlugins.find((plugin) => plugin.name === "tf-helper")!;
  assert.deepEqual(orvletAvailablePluginSummarySchema.parse(marked).suggestedForFolder, ["has files matching **/*.tf"]);
  for (const plugin of overview.availablePlugins) {
    assert.equal(orvletAvailablePluginSummarySchema.safeParse(plugin).success, true, plugin.id);
  }
});
