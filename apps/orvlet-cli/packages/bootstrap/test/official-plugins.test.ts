// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/official-plugins.test.ts
// specs/plugin-sources.md ("Bundled plugins") and specs/dynamic-workflows.md ("Bundled guide plugin"):
// every official plugin definition has a shipped package, every packaging list stages it, and a
// configuration that still names a retired plugin id resolves without diagnostics.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { discoverNodePluginsSync } from "@orvlet/adapters/plugins";
import { createNodeSkillAdapter } from "@orvlet/adapters/skills";
import { DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS as SHARED_DEFAULT_ENABLED_IDS } from "@orvlet/shared";
import { resolveOfficialPluginRoots } from "../src/app/bundled-plugins.ts";
import {
  DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS,
  OFFICIAL_PLUGIN_DEFINITIONS,
} from "../src/app/official-plugin-definitions.ts";
import { collectSeaOfficialPluginAssets, officialSeaPlugins } from "../../cli/scripts/sea-official-plugin-assets.mjs";

const MARKETPLACE = "orvlet-plugins-official";
const cliRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const repoRoot = resolve(cliRoot, "../..");
const creatorPath = "skills/skill-creator/SKILL.md";
const creatorSource = join(cliRoot, "packages/orvlet-guide-plugin", creatorPath);

const RETIRED_IDS = [
  "documents",
  "pdf",
  "presentations",
  "spreadsheets",
  "skill-creator",
  "plugin-creator",
  "restore-legacy-sessions",
  "ios-simulator",
  "android-emulator",
].map((name) => `${name}@${MARKETPLACE}`);

function packageRoot(definition: (typeof OFFICIAL_PLUGIN_DEFINITIONS)[number]): string {
  const [first] = definition.rootCandidates;
  assert.ok(first?.startsWith("packages/"), `${definition.name}: first root candidate`);
  return join(cliRoot, first);
}

test("every official plugin definition has a shipped package that matches it", () => {
  for (const definition of OFFICIAL_PLUGIN_DEFINITIONS) {
    const root = packageRoot(definition);
    const manifestPath = join(root, ".orvlet-plugin", "plugin.json");
    assert.ok(existsSync(manifestPath), `${definition.name}: ${manifestPath}`);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      name?: string;
      version?: string;
    };
    assert.equal(manifest.name, definition.name);
    assert.equal(manifest.version, definition.version, `${definition.name}: manifest version`);
    for (const seedPath of definition.requiredSeedPaths ?? []) {
      assert.ok(existsSync(join(root, seedPath)), `${definition.name}: ${seedPath}`);
    }
  }
});

test("retired and planned plugin ids are not defined", () => {
  const defined = new Set(
    OFFICIAL_PLUGIN_DEFINITIONS.map((definition) => `${definition.name}@${MARKETPLACE}`),
  );
  for (const id of RETIRED_IDS) assert.equal(defined.has(id), false, id);
  assert.deepEqual(
    [...defined].sort(),
    [`browser-use@${MARKETPLACE}`, `node-repl-host@${MARKETPLACE}`, `orvlet-guide@${MARKETPLACE}`],
  );
});

test("the shared default-enabled set matches the definitions", () => {
  assert.deepEqual([...SHARED_DEFAULT_ENABLED_IDS].sort(), [...DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS].sort());
});

test("every packaging list stages every defined plugin", () => {
  const seaNames = new Map(officialSeaPlugins.map((plugin) => [plugin.name, plugin.version]));
  const desktopBundle = readFileSync(
    join(repoRoot, "packages/desktop/scripts/prepare-agent-node-bundle.mjs"),
    "utf8",
  );
  const remotePrebuilds = readFileSync(join(repoRoot, "scripts/prepare-prebuilds.mjs"), "utf8");
  const remoteContract = readFileSync(
    join(repoRoot, "packages/server/src/remote/orvletAgentOfficialPluginAssets.ts"),
    "utf8",
  );
  for (const definition of OFFICIAL_PLUGIN_DEFINITIONS) {
    const stagedPath = definition.rootCandidates[0];
    assert.equal(seaNames.get(definition.name), definition.version, `SEA: ${definition.name}`);
    assert.ok(desktopBundle.includes(`stagedPath: "${stagedPath}"`), `desktop bundle: ${stagedPath}`);
    assert.ok(remotePrebuilds.includes(`stagedPath: "${stagedPath}"`), `remote prebuilds: ${stagedPath}`);
  }
  assert.ok(remoteContract.includes('"orvlet-guide-plugin"'), "remote contract: orvlet-guide-plugin");
});

test("retired plugin ids produce no diagnostics and the default Guide loads its own skill creator", async () => {
  const storageRoot = mkdtempSync(join(tmpdir(), "orvlet-official-plugins-"));
  const workingDirectory = mkdtempSync(join(tmpdir(), "orvlet-official-plugins-work-"));
  try {
    const enabledPlugins: Record<string, boolean> = {};
    for (const id of RETIRED_IDS) enabledPlugins[id] = true;
    enabledPlugins[`plugin-creator@${MARKETPLACE}`] = false;
    const outcome = discoverNodePluginsSync({
      config: {
        dirs: [],
        enabled: true,
        enabledPlugins,
        extraKnownMarketplaces: {},
        options: {},
        suppressedBuiltins: [],
      },
      env: {},
      ...resolveOfficialPluginRoots({ storageRoot }),
      officialPluginsEnabledByDefault: DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS,
      storageRoot,
      workingDirectory,
    });
    assert.deepEqual(outcome.diagnostics, []);
    assert.deepEqual(
      outcome.plugins.map((plugin) => plugin.id).sort(),
      [`browser-use@${MARKETPLACE}`, `node-repl-host@${MARKETPLACE}`, `orvlet-guide@${MARKETPLACE}`],
    );
    const guide = outcome.plugins.find((plugin) => plugin.id === `orvlet-guide@${MARKETPLACE}`);
    assert.equal(guide?.enabled, true);
    assert.ok(
      outcome.commandRoots.some((root) => existsSync(join(root.path, "workflow.md"))),
      "the /workflow command root is loaded",
    );
    assert.ok(
      outcome.skillRoots.some((root) => existsSync(join(root.path, "dynamic-workflows", "SKILL.md"))),
      "the dynamic-workflows skill root is loaded",
    );
    const { metadata, content, truncated } = await createNodeSkillAdapter().loadSkill({
      name: "orvlet-guide:skill-creator",
      roots: outcome.skillRoots,
      workingDirectory,
    });
    assert.equal(metadata.pluginId, guide?.id);
    assert.equal(metadata.name, "skill-creator");
    assert.equal(truncated, false);
    assert.deepEqual(readFileSync(metadata.path), readFileSync(creatorSource));
    assert.match(content, /orvlet skills inspect/u);
  } finally {
    rmSync(storageRoot, { force: true, recursive: true });
    rmSync(workingDirectory, { force: true, recursive: true });
  }
});

test("the guide plugin text is English and names no upstream vendor", () => {
  const root = join(cliRoot, "packages/orvlet-guide-plugin");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.push(path);
    }
  };
  walk(root);
  assert.ok(files.length >= 6);
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /\p{Script=Han}/u, `${file}: Han text`);
    assert.doesNotMatch(text, /zcode|z\.ai|zhipu|bigmodel|\bglm\b/iu, `${file}: vendor token`);
  }
  const command = readFileSync(join(root, "commands/workflow.md"), "utf8");
  assert.match(command, /^skills: dynamic-workflows$/mu);
  assert.match(command, /\$ARGUMENTS/u);
  const skill = readFileSync(join(root, "skills/dynamic-workflows/SKILL.md"), "utf8");
  assert.match(skill, /^name: dynamic-workflows$/mu);
  // Ledger row 2260: the MCP management skill ships in the guide plugin and describes the real
  // `orvlet mcp` surface — both scopes and their files, the sign-in and trust steps.
  const mcpSkill = readFileSync(join(root, "skills/managing-mcp-servers/SKILL.md"), "utf8");
  assert.match(mcpSkill, /^name: managing-mcp-servers$/mu);
  assert.match(mcpSkill, /orvlet mcp add/u);
  assert.match(mcpSkill, /~\/\.orvlet\/cli\/config\.json/u);
  assert.match(mcpSkill, /\.orvlet\/config\.json/u);
  assert.match(mcpSkill, /orvlet mcp login/u);
  // The exact Add shape: scope before `--`, the pinned package after it, and no `--version` flag.
  assert.match(mcpSkill, /orvlet mcp add everything --scope project -- npx -y @modelcontextprotocol\/server-everything@1\.2\.3/u);
  assert.match(mcpSkill, /no `--version` flag/u);
  // No hard skill gate in Orvlet: the skill must not claim that the tools refuse to run without it.
  assert.doesNotMatch(skill, /refuse to run until this skill/u);
  assert.doesNotMatch(skill, /retunes that run in place/u);
});


test("SEA asset staging includes the skill creator and every shipped Guide skill and notice", async (t) => {
  const stagingDirectory = mkdtempSync(join(tmpdir(), "orvlet-guide-assets-"));
  t.after(() => rmSync(stagingDirectory, { force: true, recursive: true }));
  const { manifest } = await collectSeaOfficialPluginAssets({ root: cliRoot, stagingDirectory });
  const guide = manifest.plugins.find((plugin) => plugin.name === "orvlet-guide");
  assert.ok(guide);
  const hashes = new Map(guide.files.map((file) => [file.path, file.sha256]));
  const creator = guide.files.find((file) => file.path === creatorPath);
  assert.equal(creator?.sha256, createHash("sha256").update(readFileSync(creatorSource)).digest("hex"));
  const helpDirectory = "skills/orvlet-guide/docs";
  const helpRoot = join(cliRoot, "packages/orvlet-guide-plugin", helpDirectory);
  for (const name of readdirSync(helpRoot)) {
    const staged = guide.files.find((file) => file.path === `${helpDirectory}/${name}`);
    assert.equal(staged?.sha256, createHash("sha256").update(readFileSync(join(helpRoot, name))).digest("hex"), name);
  }
  const root = join(cliRoot, "packages/orvlet-guide-plugin");
  const definition = OFFICIAL_PLUGIN_DEFINITIONS.find((plugin) => plugin.name === guide.name);
  assert.ok(definition?.requiredSeedPaths);
  for (const path of definition.requiredSeedPaths) assert.ok(hashes.has(path), path);
  // Check the entire skill tree, including every pack and notice shipped by this edition.
  for (const path of readdirSync(join(root, "skills"), { recursive: true })) {
    if (typeof path !== "string" || !/\.(?:md|txt)$/iu.test(path)) continue;
    const digest = createHash("sha256").update(readFileSync(join(root, "skills", path))).digest("hex");
    assert.equal(hashes.get(`skills/${path}`), digest, path);
  }
});
