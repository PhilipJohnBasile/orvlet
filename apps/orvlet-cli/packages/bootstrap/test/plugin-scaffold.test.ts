// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/plugin-scaffold.test.ts
// Plugin creator (specs/plugin-creator.md) in an isolated home: the skeleton, a clean validation,
// refusals that write nothing, and the documented try-out path (add the created marketplace, install
// the plugin, see its skill and command). Nothing contacts the network.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createOrvletPluginScaffold, PluginScaffoldError, shellQuote } from "../src/plugin-scaffold.ts";
import { addOrvletPluginMarketplace, installOrvletMarketplacePlugin, listOrvletPlugins } from "../src/plugins.ts";

let home: string;
let workspace: string;
let env: NodeJS.ProcessEnv;
const savedEnv = { ...process.env };

before(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-plugin-scaffold-")));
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

test("creates a valid plugin in a local development marketplace, and the try-out path installs it", async () => {
  const directory = join(home, "work", "release-notes");
  const result = await createOrvletPluginScaffold({ directory, env, workingDirectory: workspace });
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.deepEqual(result.diagnostics.filter((diagnostic) => diagnostic.severity === "error"), []);
  assert.equal(result.plugin, "release-notes");
  assert.equal(result.marketplace, "release-notes-dev");
  assert.deepEqual(result.files, [
    ".claude-plugin/marketplace.json",
    "plugins/release-notes/.claude-plugin/plugin.json",
    "plugins/release-notes/skills/release-notes/SKILL.md",
    "plugins/release-notes/commands/release-notes.md",
    "plugins/release-notes/README.md",
  ]);
  assert.deepEqual(result.next, [`orvlet plugins marketplace add ${directory}`, "orvlet plugins install release-notes@release-notes-dev"]);
  const manifest = JSON.parse(await readFile(join(directory, "plugins/release-notes/.claude-plugin/plugin.json"), "utf8"));
  assert.deepEqual(Object.keys(manifest), ["name", "version", "description"], "no hooks or MCP servers");
  assert.doesNotMatch(await readFile(join(directory, "plugins/release-notes/README.md"), "utf8"), new RegExp(home, "u"), "no personal paths in files");

  // The documented next steps work with the real marketplace and install code.
  const added = await addOrvletPluginMarketplace({ source: directory, env, workingDirectory: workspace });
  assert.equal(added.name, "release-notes-dev");
  const target = { marketplace: "release-notes-dev", pluginName: "release-notes", env, workingDirectory: workspace };
  const preview = await installOrvletMarketplacePlugin(target);
  assert.equal(preview.installedPlugins.length, 0);
  assert.equal(preview.contentReview?.complete, true);
  const installed = await installOrvletMarketplacePlugin({ ...target, contentReviewId: preview.contentReview!.reviewId });
  assert.deepEqual(installed.diagnostics.filter((diagnostic) => diagnostic.severity === "error"), []);
  const plugin = listOrvletPlugins({ env, workingDirectory: workspace }).plugins.find((item) => item.id === "release-notes@release-notes-dev");
  assert.ok(plugin, "installed plugin is listed");
  assert.equal(plugin.enabled, true);
  const kinds = plugin.components.filter((group) => group.items.length > 0).map((group) => group.kind).sort();
  assert.deepEqual(kinds, ["command", "skill"], "the example skill and command load");
});

test("a bad name or a non-empty directory is refused and nothing is written", async () => {
  const badName = join(home, "work", "Bad_Name");
  await assert.rejects(createOrvletPluginScaffold({ directory: badName, env, workingDirectory: workspace }), (error: unknown) =>
    error instanceof PluginScaffoldError && /lowercase letters, digits and hyphens: Bad_Name/u.test(error.message),
  );
  await assert.rejects(readdir(badName));
  const taken = join(home, "work", "taken");
  await mkdir(taken, { recursive: true });
  await writeFile(join(taken, "notes.txt"), "keep me\n");
  await assert.rejects(createOrvletPluginScaffold({ directory: taken, env, workingDirectory: workspace }), /already exists and is not empty/u);
  assert.deepEqual(await readdir(taken), ["notes.txt"]);
  // A symbolic link, even to an empty folder, is refused.
  const target = join(home, "work", "link-target");
  await mkdir(target, { recursive: true });
  const linked = join(home, "work", "linked-plugin");
  await symlink(target, linked);
  await assert.rejects(createOrvletPluginScaffold({ directory: linked, env, workingDirectory: workspace }), /is a symbolic link; choose a real folder/u);
  assert.deepEqual(await readdir(target), []);
  // An empty folder is fine.
  const empty = join(home, "work", "empty-ok");
  await mkdir(empty, { recursive: true });
  assert.equal((await createOrvletPluginScaffold({ directory: empty, env, workingDirectory: workspace })).ok, true);
});

test("the printed try-out command quotes a directory with spaces or quotes", async () => {
  assert.equal(shellQuote("/tmp/plain-dir/x_1"), "/tmp/plain-dir/x_1");
  assert.equal(shellQuote("/tmp/My Plugins/x"), "'/tmp/My Plugins/x'");
  assert.equal(shellQuote("/tmp/it's; rm -rf ~/x"), "'/tmp/it'\\''s; rm -rf ~/x'");
  const directory = join(home, "with space's", "quoted-one");
  const result = await createOrvletPluginScaffold({ directory, env, workingDirectory: workspace });
  assert.equal(result.ok, true);
  assert.equal(result.next[0], `orvlet plugins marketplace add '${directory.replaceAll("'", "'\\''")}'`);
});
