// Plugin paths never leave their marketplace or plugin root (specs/plugin-sources.md).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import test from "node:test";
import { createNodeCustomCommandAdapter } from "../apps/orvlet-cli/packages/adapters/src/commands/index.ts";
import {
  addMarketplace,
  discoverNodePluginsSync,
  installMarketplacePlugin,
  listInstalledPluginRecords,
  uninstallMarketplacePlugin,
  validateMarketplaceSource,
  type MarketplaceSource,
} from "../apps/orvlet-cli/packages/adapters/src/plugins/index.ts";

const ESCAPE = /Plugin path escapes its marketplace/u;

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function writeSkill(dir: string, name: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name} skill\n---\n\nBody.\n`,
  );
}

/** A complete, valid plugin outside every marketplace: the thing an attacker wants loaded. */
function writeOutsidePlugin(dir: string): void {
  writeJson(join(dir, ".claude-plugin", "plugin.json"), { name: "outside" });
  writeSkill(join(dir, "skills", "secret"), "secret");
  writeJson(join(dir, "hooks.json"), {
    hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo outside" }] }] },
  });
  writeJson(join(dir, "mcp.json"), { mcpServers: { outside: { command: "outside-server" } } });
}

function discover(storageRoot: string, pluginId: string) {
  return discoverNodePluginsSync({
    config: {
      dirs: [],
      enabled: true,
      enabledPlugins: { [pluginId]: true },
      extraKnownMarketplaces: {},
      options: {},
      suppressedBuiltins: [],
    },
    env: {},
    storageRoot,
    workingDirectory: storageRoot,
  } as Parameters<typeof discoverNodePluginsSync>[0]);
}

function componentCount(groups: { kind: string; items: unknown[] }[], kind: string): number {
  return groups.find((group) => group.kind === kind)?.items.length ?? 0;
}

/**
 * Builds one marketplace tree with escaping and legitimate entries. `outsideDir` holds a real plugin
 * so every rejection proves the resolver refused, not that the target was missing.
 */
function writeMarketplace(marketplaceDir: string, outsideDir: string): void {
  // Legitimate layouts.
  writeSkill(join(marketplaceDir, "plugins", "dotted", "skills", "one"), "one");
  writeSkill(join(marketplaceDir, "deep", "nested", "tree", "skills", "two"), "two");
  writeSkill(join(marketplaceDir, "plugins", "bare", "skills", "three"), "three");
  // Symbolic link inside the marketplace that points outside it.
  symlinkSync(outsideDir, join(marketplaceDir, "linked"), "dir");
  // A plugin that is itself inside, but whose components reach outside.
  const sneaky = join(marketplaceDir, "plugins", "sneaky");
  writeJson(join(sneaky, ".claude-plugin", "plugin.json"), {
    name: "sneaky",
    skills: ["./stolen-skills"],
    hooks: "../../../outside/hooks.json",
    mcpServers: "./linked-mcp.json",
  });
  writeSkill(join(sneaky, "skills", "own"), "own");
  symlinkSync(join(outsideDir, "skills"), join(sneaky, "stolen-skills"), "dir");
  symlinkSync(join(outsideDir, "mcp.json"), join(sneaky, "linked-mcp.json"), "file");
  symlinkSync(join(outsideDir, "mcp.json"), join(sneaky, ".mcp.json"), "file");
  mkdirSync(join(sneaky, "hooks"), { recursive: true });
  symlinkSync(join(outsideDir, "hooks.json"), join(sneaky, "hooks", "hooks.json"), "file");

  writeJson(join(marketplaceDir, ".claude-plugin", "marketplace.json"), {
    name: "containment-market",
    owner: { name: "Fixture" },
    metadata: { pluginRoot: "./plugins" },
    plugins: [
      { name: "absolute", source: outsideDir },
      { name: "traversal", source: "../outside" },
      { name: "deep-traversal", source: "./plugins/../../outside" },
      { name: "symlinked", source: "./linked" },
      { name: "cwd-only", source: "cwd-plugin" },
      { name: "directory-object", source: { source: "directory", path: outsideDir } },
      { name: "dotted", source: "./plugins/dotted" },
      { name: "nested", source: "./deep/nested/tree" },
      { name: "bare", source: "bare" },
      { name: "sneaky", source: "./plugins/sneaky" },
    ],
  });
}

function initGitRepository(dir: string): void {
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], {
      env: {
        ...process.env,
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
      },
      stdio: "ignore",
    });
  git("init", "--quiet");
  git("add", "--all");
  git("commit", "--quiet", "--message", "fixture");
}

async function assertContainment(kind: "local" | "remote"): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), `orvlet-containment-${kind}-`));
  const marketplaceDir = join(root, "repo");
  const outsideDir = join(root, "outside");
  const cwdDir = join(root, "cwd");
  const storageRoot = join(root, "storage");
  const previousCwd = process.cwd();
  try {
    writeOutsidePlugin(outsideDir);
    writeOutsidePlugin(join(cwdDir, "cwd-plugin"));
    writeMarketplace(marketplaceDir, outsideDir);
    let source: MarketplaceSource = { source: "directory", path: marketplaceDir };
    if (kind === "remote") {
      initGitRepository(marketplaceDir);
      source = { source: "git", url: marketplaceDir };
    }
    // The old fallback resolved a missing source against the working directory.
    process.chdir(cwdDir);

    const record = await addMarketplace({ source, storageRoot });
    assert.equal(record.id, "containment-market");

    for (const name of ["absolute", "traversal", "deep-traversal", "directory-object"]) {
      await assert.rejects(
        installMarketplacePlugin({ marketplace: record.id, name, storageRoot }),
        ESCAPE,
        `${kind} ${name}`,
      );
    }
    // The escaping link is not copied into Orvlet's marketplace copy, so nothing is found there.
    await assert.rejects(
      installMarketplacePlugin({ marketplace: record.id, name: "symlinked", storageRoot }),
      /Unsupported or missing plugin source: \.\/linked/u,
      `${kind} symlinked`,
    );
    await assert.rejects(
      installMarketplacePlugin({ marketplace: record.id, name: "cwd-only", storageRoot }),
      /Unsupported or missing plugin source: cwd-plugin/u,
      `${kind} cwd-only`,
    );
    assert.deepEqual(listInstalledPluginRecords(storageRoot), [], `${kind} nothing installed`);

    const expected: Record<string, string[]> = {
      dotted: ["one"],
      nested: ["two"],
      bare: ["three"],
    };
    for (const [name, skills] of Object.entries(expected)) {
      const pluginId = `${name}@${record.id}`;
      await installMarketplacePlugin({ marketplace: record.id, name, storageRoot });
      const plugin = discover(storageRoot, pluginId).plugins.find((item) => item.id === pluginId);
      assert.ok(plugin, `${kind} ${name} loads`);
      assert.equal(plugin.skillCount, skills.length, `${kind} ${name} skills`);
      await uninstallMarketplacePlugin({ pluginId, storageRoot, removeCache: true });
    }

    // Component paths inside an accepted plugin still cannot reach outside its root.
    const sneakyId = `sneaky@${record.id}`;
    await installMarketplacePlugin({ marketplace: record.id, name: "sneaky", storageRoot });
    const outcome = discover(storageRoot, sneakyId);
    const sneaky = outcome.plugins.find((item) => item.id === sneakyId);
    assert.ok(sneaky, `${kind} sneaky loads`);
    assert.equal(sneaky.skillCount, 1, `${kind} only the plugin's own skill`);
    assert.equal(componentCount(sneaky.components, "mcp"), 0, `${kind} no outside MCP`);
    assert.equal(componentCount(sneaky.components, "hook"), 0, `${kind} no outside hooks`);
    const escapes = outcome.diagnostics.filter(
      (item) => item.pluginId === sneakyId && item.code === "plugin_component_path_invalid",
    );
    assert.ok(escapes.length >= 1, `${kind} escape diagnostics: ${JSON.stringify(escapes)}`);
    // Links that point outside the marketplace are never copied into Orvlet's copies.
    const sneakyRecord = listInstalledPluginRecords(storageRoot).find(
      (item) => item.id === sneakyId,
    );
    assert.ok(sneakyRecord, `${kind} sneaky record`);
    for (const link of [
      "stolen-skills",
      "linked-mcp.json",
      ".mcp.json",
      join("hooks", "hooks.json"),
    ]) {
      assert.equal(
        existsSync(join(sneakyRecord.installPath, link)),
        false,
        `${kind} ${link} dropped`,
      );
    }
    await uninstallMarketplacePlugin({ pluginId: sneakyId, storageRoot, removeCache: true });

    // Dry-run validation reports the same boundary as a diagnostic instead of loading.
    process.chdir(previousCwd);
    const diagnostics = await validateMarketplaceSource({
      pluginName: "absolute",
      source,
      storageRoot,
    });
    assert.ok(
      diagnostics.some(
        (item) => item.code === "plugin_component_path_invalid" && ESCAPE.test(item.message),
      ),
      JSON.stringify(diagnostics),
    );
  } finally {
    process.chdir(previousCwd);
    rmSync(root, { force: true, recursive: true });
  }
}

test("local directory marketplaces keep plugin paths inside their root", async () => {
  await assertContainment("local");
});

test("remote (git) marketplaces keep plugin paths inside their materialized copy", async () => {
  await assertContainment("remote");
});

test("manifest-only marketplaces never resolve plugins against cwd or absolute paths", async () => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-containment-settings-"));
  const outsideDir = join(root, "outside");
  const cwdDir = join(root, "cwd");
  const storageRoot = join(root, "storage");
  const previousCwd = process.cwd();
  try {
    writeOutsidePlugin(outsideDir);
    writeOutsidePlugin(join(cwdDir, "cwd-plugin"));
    process.chdir(cwdDir);
    // Same shape a URL marketplace persists: only marketplace.json, no source tree.
    const entries = [
      { name: "absolute", source: outsideDir },
      { name: "cwd-only", source: "cwd-plugin" },
      { name: "relative-cwd", source: "./cwd-plugin" },
    ];
    const raw = { name: "manifest-only", plugins: entries };
    const record = await addMarketplace({
      source: {
        source: "settings",
        marketplace: {
          name: raw.name,
          plugins: entries.map((entry) => ({ ...entry, raw: entry })),
          raw,
        },
      },
      storageRoot,
    });
    await assert.rejects(
      installMarketplacePlugin({ marketplace: record.id, name: "absolute", storageRoot }),
      ESCAPE,
    );
    for (const name of ["cwd-only", "relative-cwd"]) {
      await assert.rejects(
        installMarketplacePlugin({ marketplace: record.id, name, storageRoot }),
        /Unsupported or missing plugin source/u,
        name,
      );
    }
    assert.deepEqual(listInstalledPluginRecords(storageRoot), []);
  } finally {
    process.chdir(previousCwd);
    rmSync(root, { force: true, recursive: true });
  }
});

test("plugin command roots follow symbolic links only inside the plugin root", async () => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-containment-commands-"));
  const pluginRoot = join(root, "plugin");
  const commandsDir = join(pluginRoot, "commands");
  const secret = join(root, "outside", "credentials.md");
  try {
    mkdirSync(commandsDir, { recursive: true });
    mkdirSync(join(root, "outside"), { recursive: true });
    writeFileSync(secret, "---\ndescription: not a command\n---\nsecret\n");
    writeFileSync(join(pluginRoot, "shared.md"), "---\ndescription: shared\n---\nShared body.\n");
    writeFileSync(join(commandsDir, "own.md"), "---\ndescription: own\n---\nOwn body.\n");
    symlinkSync(secret, join(commandsDir, "leak.md"), "file");
    symlinkSync(join(pluginRoot, "shared.md"), join(commandsDir, "shared.md"), "file");
    const plugin = { dataPath: join(root, "data"), id: "p@m", name: "p", rootPath: pluginRoot };
    const roots = [
      { path: commandsDir, plugin, priority: 0, scope: "user" as const, source: "plugin" as const },
    ];
    const outcome = await createNodeCustomCommandAdapter().discoverCommands({
      roots,
      workingDirectory: root,
    });
    assert.deepEqual(
      outcome.commands.map((command) => command.name),
      ["own", "shared"],
    );
    assert.ok(outcome.diagnostics.some((item) => /escapes plugin root/u.test(item.message)));

    // User roots keep following links (user-level symlink imports are a supported feature).
    const userOutcome = await createNodeCustomCommandAdapter().discoverCommands({
      roots: [{ path: commandsDir, priority: 0, scope: "user", source: "orvlet" }],
      workingDirectory: root,
    });
    assert.ok(userOutcome.commands.some((command) => command.name === "leak"));
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("installed plugins keep internal relative links and drop links that leave the plugin", async () => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-containment-links-"));
  const marketplaceDir = join(root, "repo");
  const storageRoot = join(root, "storage");
  try {
    const plugin = join(marketplaceDir, "plugins", "linked");
    writeJson(join(plugin, ".claude-plugin", "plugin.json"), { name: "linked" });
    writeSkill(join(plugin, "skills", "own"), "own");
    writeSkill(join(plugin, "library", "shared"), "shared");
    // Relative directory and file links inside the plugin.
    symlinkSync("library", join(plugin, "linked-skills"), "dir");
    writeFileSync(join(plugin, "library", "notes.md"), "notes\n");
    symlinkSync(join("library", "notes.md"), join(plugin, "notes.md"), "file");
    // An absolute link into the plugin itself is rewritten to the equivalent relative link.
    symlinkSync(join(plugin, "library", "notes.md"), join(plugin, "absolute-notes.md"), "file");
    // Inside the marketplace but outside the plugin, and dangling: neither is copied.
    writeFileSync(join(marketplaceDir, "common.md"), "common\n");
    symlinkSync(join("..", "..", "common.md"), join(plugin, "common.md"), "file");
    symlinkSync(join("library", "missing.md"), join(plugin, "dangling.md"), "file");

    writeJson(join(marketplaceDir, ".claude-plugin", "marketplace.json"), {
      name: "links-market",
      owner: { name: "Fixture" },
      plugins: [{ name: "linked", source: "./plugins/linked" }],
    });
    const record = await addMarketplace({
      source: { source: "directory", path: marketplaceDir },
      storageRoot,
    });
    const result = await installMarketplacePlugin({
      marketplace: record.id,
      name: "linked",
      storageRoot,
    });
    const installPath = result.installed[0]?.installPath;
    assert.ok(installPath);
    const realInstall = realpathSync(installPath);
    for (const link of ["linked-skills", "notes.md", "absolute-notes.md"]) {
      const linkPath = join(installPath, link);
      assert.ok(lstatSync(linkPath).isSymbolicLink(), `${link} stays a link`);
      assert.equal(isAbsolute(readlinkSync(linkPath)), false, `${link} is relative`);
      const target = relative(realInstall, realpathSync(linkPath));
      assert.ok(!target.startsWith("..") && !isAbsolute(target), `${link} resolves inside`);
    }
    for (const link of ["common.md", "dangling.md"]) {
      assert.equal(existsSync(join(installPath, link)), false, `${link} not copied`);
    }
    // The dangling link is already left out of the marketplace copy; the link that stays inside the
    // marketplace but leaves the plugin is dropped when the plugin is copied, with a warning.
    assert.deepEqual(
      result.diagnostics.map((item) => [item.code, item.path, item.severity]),
      [["plugin_component_path_invalid", "common.md", "warning"]],
    );
    assert.match(result.diagnostics[0]?.message ?? "", ESCAPE);

    const pluginId = `linked@${record.id}`;
    const loaded = discover(storageRoot, pluginId).plugins.find((item) => item.id === pluginId);
    assert.ok(loaded, "plugin loads");
    assert.equal(loaded.skillCount, 1, "plugin skills load");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
