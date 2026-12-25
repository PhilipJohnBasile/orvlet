import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

export const seaOfficialPluginAssetPrefix = "orvlet-official-plugins/";
export const seaOfficialPluginManifestAssetKey = `${seaOfficialPluginAssetPrefix}manifest.json`;
const browserUseRequiredRuntimePaths = [
  "scripts/browser-client.mjs",
  "docs/api.json",
  "docs/documents.json",
  "docs/overview.md",
  // recording lookup It is recording API the model entrance, SEA Not accepted the plug-in assets missing the original text.
  "docs/recording.md",
  "docs/workflow.md",
  "skills/control-browser/SKILL.md",
  "skills/web-gui-tester/SKILL.md",
];

export const officialSeaPlugins = [
  {
    // node_repl host: the Browser Use runtime, not a user-facing plugin (no skill, no marketplace
    // listing). It must always be embedded in releases, otherwise Browser Use has no host to run on.
    marketplace: "orvlet-plugins-official",
    name: "node-repl-host",
    packageName: "@orvlet/node-repl-host",
    requiresRuntime: true,
    requiredRuntimePaths: ["dist/mcp/server.js"],
    rootPath: join("packages", "node-repl-host"),
    version: "0.6.0",
  },
  {

    marketplace: "orvlet-plugins-official",
    name: "browser-use",
    packageName: "@orvlet/browser-use-plugin",
    requiresRuntime: true,
    // Browser Use of runtime, client, API Documents and skills the same publication unit;
    // SEA Construction must refuse any defect before embedded, and cannot leave the damaged product to the user’s launch until it is discovered.
    requiredRuntimePaths: browserUseRequiredRuntimePaths,
    rootPath: join("packages", "browser-use-plugin"),
    // SEA The list is still referring to the old version, runtime and the official definition accurately matching failure,
    // The result is not the product seed browser-use, It cannot be arranged by the host node_repl MCP.
    version: "0.5.1",
  },
  {
    // Content-only plugin: the /workflow command and the dynamic-workflows skill. Name and version
    // must match bootstrap's official-plugin-definitions.ts or the SEA seed skips it.
    marketplace: "orvlet-plugins-official",
    name: "orvlet-guide",
    packageName: "orvlet-guide",
    requiresRuntime: false,
    requiredSeedPaths: [
      "skills/skill-creator/SKILL.md",
      "commands/workflow.md",
      "skills/dynamic-workflows/SKILL.md",
      "skills/dynamic-workflows/examples.md",
      "skills/dynamic-workflows/patterns.md",
      "commands/teamwork.md",
      "commands/research.md",
      "skills/teamwork/SKILL.md",
      "skills/deep-research/SKILL.md",
      "commands/orchestrate.md",
      "skills/orchestrate/SKILL.md",
      "commands/grill-me.md",
      "commands/motion.md",
      // Inline charts and document output (specs/inline-visualization.md, specs/document-skills.md).
      "skills/data-visualization/SKILL.md",
      "skills/docx/SKILL.md",
      "skills/pptx/SKILL.md",
      "skills/xlsx/SKILL.md",
      "skills/pdf/SKILL.md",
      "skills/latex/SKILL.md",
      "skills/write-in-my-style/SKILL.md",
      "skills/making-a-music-video/SKILL.md",
      "skills/learn-facts/SKILL.md",
      // Opt-in careful-engineer method skill with MIT notice (specs/careful-engineer-skill.md, row 1700).
      "skills/careful-engineer/SKILL.md",
      "skills/careful-engineer/LICENSE-MIT.txt",
      // Living spec graph skill with ThinkRail Apache-2.0 notice (specs/spec-graph.md, row 2025).
      "skills/spec-graph/SKILL.md",
      "skills/shipping-a-pr/SKILL.md",
      "skills/shipping-a-pr/checks.md",
      "skills/shipping-a-pr/scripts/pr-status.mjs",
      "skills/shipping-a-pr/syncing.md",
      "skills/shipping-a-pr/scripts/pr-sync.mjs",
      "skills/shipping-a-pr/screenshots.md",
      "skills/shipping-a-pr/scripts/pr-assets.mjs",
      // Design gate workflow skills with ThinkRail Apache-2.0 notices (specs/design-gate.md, row 2047).
      "skills/choosing-a-workflow/SKILL.md",
      "skills/brainstorming/SKILL.md",
      "skills/brainstorming/fixing-a-bug.md",
      "skills/asking-user-questions/SKILL.md",
      // New-project interview skills with ThinkRail Apache-2.0 notices (specs/starting-a-new-project.md, row 2098).
      "skills/starting-a-new-project/SKILL.md",
      // Set up a project's spec graph from its code (specs/spec-graph.md, row 2032).
      "skills/setting-up-a-project/SKILL.md",
      "skills/importing-a-codebase/SKILL.md",
      "skills/writing-specs/SKILL.md",
      // The Orvlet guide skill and its bundled docs (specs/orvlet-guide-skill.md).
      "skills/orvlet-guide/SKILL.md",
      "skills/orvlet-guide/docs/settings-reference.md",
      "skills/orvlet-guide/docs/index.md",
      "skills/orvlet-guide/docs/capabilities.md",
    ],
    rootPath: join("packages", "orvlet-guide-plugin"),
    version: "0.6.6",
  },
];

export const collectSeaOfficialPluginAssets = async ({
  requireRuntime = false,
  root,
  stagingDirectory,
} = {}) => {
  const files = [];
  const assets = {};
  const plugins = [];

  await rm(stagingDirectory, {
    force: true,
    recursive: true,
  });

  for (const plugin of officialSeaPlugins) {
    const pluginRoot = resolve(root, plugin.rootPath);
    const seedFiles = await collectPluginFilePaths(pluginRoot, plugin);
    // Only provided skills No content plugins MCP server, using requiresRuntime:false passing the test;
    // The rest of the plugins are still to be checked here while running, to avoid the release of products that lack the executable input.
    if (requireRuntime && plugin.requiresRuntime !== false) assertPluginRuntime(pluginRoot, plugin);

    const pluginFiles = [];
    for (const [relativePath, sourcePath] of seedFiles) {
      const bytes = await readFile(sourcePath);
      const sourceStats = await stat(sourcePath);
      const assetPath = toPosixPath(
        join(plugin.marketplace, plugin.name, plugin.version, relativePath),
      );
      assets[`${seaOfficialPluginAssetPrefix}${assetPath}`] = sourcePath;
      const file = {
        mode: modeForSeedFile(relativePath, sourceStats.mode),
        path: toPosixPath(relativePath),
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
      pluginFiles.push(file);
      files.push({
        ...file,
        plugin: plugin.name,
      });
    }

    pluginFiles.sort((left, right) => left.path.localeCompare(right.path));
    plugins.push({
      files: pluginFiles,
      marketplace: plugin.marketplace,
      name: plugin.name,
      version: plugin.version,
    });
  }

  plugins.sort((left, right) => left.name.localeCompare(right.name));
  const manifestHash = createHash("sha256")
    .update(
      JSON.stringify(
        plugins.map((plugin) => [
          plugin.marketplace,
          plugin.name,
          plugin.version,
          plugin.files.map(({ path, sha256, mode }) => [path, sha256, modeForSeedFile(path, mode)]),
        ]),
      ),
    )
    .digest("hex");
  const manifest = {
    hash: manifestHash,
    plugins,
    version: 1,
  };
  const manifestPath = resolve(stagingDirectory, "official-plugins-manifest.json");
  await mkdir(stagingDirectory, {
    recursive: true,
  });
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  assets[seaOfficialPluginManifestAssetKey] = manifestPath;

  return {
    assets,
    manifest,
  };
};

async function collectPluginFilePaths(pluginRoot, plugin) {
  const files = new Map();
  for await (const sourcePath of walkFiles(pluginRoot)) {
    const relativePath = relative(pluginRoot, sourcePath);
    if (shouldIncludePluginFile(relativePath)) files.set(toPosixPath(relativePath), sourcePath);
  }
  if (!files.has(".orvlet-plugin/plugin.json")) {
    throw new Error(`Missing ${plugin.name} plugin manifest at ${pluginRoot}`);
  }
  // Only staging a built guide requires compiled CLI contracts. Shell-only Mac builds stay independent.
  const editionAssets = plugin.name === "orvlet-guide"
    ? (await import("@orvlet/contracts/plugins")).GUIDE_EDITION_ASSETS
    : [];
  for (const relativePath of [...(plugin.requiredSeedPaths ?? []), ...editionAssets]) {
    if (!files.has(relativePath)) {
      throw new Error(`Missing ${plugin.name} required seed asset at ${join(pluginRoot, relativePath)}`);
    }
  }
  return files;
}

export async function stageOfficialGuidePlugin(cliRoot, agentDirectory) {
  const guide = officialSeaPlugins.find((plugin) => plugin.name === "orvlet-guide");
  const files = await collectPluginFilePaths(join(cliRoot, guide.rootPath), guide);
  for (const [relativePath, sourcePath] of files) {
    const target = join(agentDirectory, guide.rootPath, relativePath);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(sourcePath, target);
  }
}

function assertPluginRuntime(pluginRoot, plugin) {
  for (const relativePath of plugin.requiredRuntimePaths ?? ["dist/mcp/server.js"]) {
    const runtimePath = join(pluginRoot, ...relativePath.split("/"));
    if (!existsSync(runtimePath)) {
      const assetKind = relativePath === "dist/mcp/server.js" ? "MCP runtime" : "runtime asset";
      throw new Error(
        `Missing ${plugin.name} ${assetKind} at ${runtimePath}. ` +
          `Run \`pnpm --filter ${plugin.packageName} build\` before \`pnpm sea\`.`,
      );
    }
  }
}

async function* walkFiles(directory) {
  const entries = await readdir(directory, {
    withFileTypes: true,
  });

  for (const entry of entries) {
    if (shouldSkipDirectory(entry.name)) continue;
    const fullPath = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      yield* walkFiles(fullPath);
      continue;
    }
    if (entry.isFile()) {
      yield fullPath;
    }
  }
}

const shouldSkipDirectory = (name) =>
  name === "node_modules" ||
  name === ".turbo" ||
  name === "coverage" ||
  name === ".venv" ||
  name === "__pycache__";

const includedTopLevelPaths = new Set([
  ".mcp.json",
  ".orvlet-plugin",
  "README.md",
  // SEA The collection of resources only allowed skills/commands, causes document-skills of judge The subsidiary does not enter the executable document.
  "agents",
  "commands",
  "dist",
  "docs",
  "hooks",
  "output-styles",
  "package.json",
  "scripts",
  "skills",
  "templates",
]);

const shouldIncludePluginFile = (relativePath) => {
  const segments = relativePath.split(sep);
  if (segments.includes(".DS_Store") || segments.some((segment) => segment.endsWith(".pyc"))) {
    return false;
  }
  const [topLevel] = relativePath.split(sep);
  return topLevel !== undefined && includedTopLevelPaths.has(topLevel);
};

const toPosixPath = (value) => value.split(sep).join("/");

const modeForSeedFile = (filePath, sourceMode) => {
  if (sourceMode !== undefined && (sourceMode & 0o111) !== 0) return 0o755;

  const normalizedPath = toPosixPath(filePath);
  if (/(?:^|\/)dist\/mcp\/server\.js$/i.test(normalizedPath)) return 0o755;
  if (normalizedPath.startsWith('hooks/') && !/\.(json|md|txt)$/iu.test(normalizedPath)) {
    return 0o755;
  }

  return 0o644;
};
