// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/managed-plugin-policy.test.ts
// specs/managed-policy.md, "Plugins": an administrator's managed-requirements.json declares a team
// marketplace, approves plugins per role and revokes plugins. A local marketplace in an isolated
// home; nothing contacts the network. A revoked installed plugin is off on the next refresh (its
// hooks and MCP servers are not loaded), cannot be turned on, and an unapproved plugin cannot be
// installed.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { MANAGED_REQUIREMENTS_FILE_ENV } from "@orvlet/shared/managed-requirements";
import {
  addOrvletPluginMarketplace,
  getOrvletPluginsOverview,
  installOrvletMarketplacePlugin,
  listOrvletPlugins,
  setOrvletPluginEnabled,
} from "../src/plugins.ts";

async function installReviewedPlugin(options: Parameters<typeof installOrvletMarketplacePlugin>[0]) {
  const preview = await installOrvletMarketplacePlugin(options);
  if (!preview.contentReview) return preview;
  assert.equal(preview.installedPlugins.length, 0);
  assert.equal(preview.contentReview.complete, true);
  return installOrvletMarketplacePlugin({ ...options, contentReviewId: preview.contentReview.reviewId });
}

let home: string;
let workspace: string;
let marketplaceDir: string;
let teamMarketplaceDir: string;
let requirementsFile: string;
let env: NodeJS.ProcessEnv;
const savedEnv = { ...process.env };

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function writeMarketplace(dir: string, name: string, plugins: string[]): Promise<void> {
  await writeJson(join(dir, ".claude-plugin", "marketplace.json"), {
    name,
    owner: { name: "Test" },
    plugins: plugins.map((plugin) => ({ name: plugin, source: `./plugins/${plugin}`, version: "1.0.0" })),
  });
  for (const plugin of plugins) {
    const root = join(dir, "plugins", plugin);
    await writeJson(join(root, ".claude-plugin", "plugin.json"), { name: plugin, version: "1.0.0" });
    await writeJson(join(root, "hooks", "hooks.json"), {
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `echo ${plugin}` }] }] },
    });
    await writeJson(join(root, ".mcp.json"), {
      mcpServers: { [`${plugin}-server`]: { command: "node", args: ["server.js"] } },
    });
  }
}

async function setRequirements(value: unknown | undefined): Promise<void> {
  if (value === undefined) {
    await rm(requirementsFile, { force: true });
    return;
  }
  await writeFile(requirementsFile, typeof value === "string" ? value : JSON.stringify(value));
}

const context = () => ({ env, workingDirectory: workspace });

before(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-managed-plugins-")));
  workspace = join(home, "project");
  marketplaceDir = join(home, "market");
  teamMarketplaceDir = join(home, "team-market");
  requirementsFile = join(home, "managed-requirements.json");
  await mkdir(workspace, { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  env = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: process.env.TMPDIR,
    ORVLET_DATA_BASE_DIR: home,
    ORVLET_STORAGE_DIR: join(home, ".orvlet"),
    [MANAGED_REQUIREMENTS_FILE_ENV]: requirementsFile,
  };
  Object.assign(process.env, env);
  await writeMarketplace(marketplaceDir, "local-market", ["demo", "other"]);
  await writeMarketplace(teamMarketplaceDir, "team-market", ["team-tool"]);
  await addOrvletPluginMarketplace({ source: marketplaceDir, ...context() });
  const installed = await installReviewedPlugin({
    marketplace: "local-market",
    pluginName: "demo",
    ...context(),
  });
  assert.deepEqual(installed.diagnostics, []);
});

after(async () => {
  for (const key of Object.keys(env)) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(home, { recursive: true, force: true });
});

function demo() {
  const outcome = listOrvletPlugins(context());
  return { outcome, plugin: outcome.plugins.find((plugin) => plugin.id === "demo@local-market") };
}

test("without a plugin policy the installed plugin is on with its hooks and MCP server", async () => {
  await setRequirements(undefined);
  const { outcome, plugin } = demo();
  assert.equal(plugin?.enabled, true);
  assert.equal(plugin?.managedBlockReason, undefined);
  assert.equal(plugin?.mcpServerNames.length, 1);
  assert.ok(outcome.mcpServers[plugin!.mcpServerNames[0]!]);
  assert.ok(outcome.hooks.PreToolUse?.length);
});

test("a revoked plugin is off on the next refresh, loads nothing and cannot be turned on", async () => {
  await setRequirements({ version: 1, plugins: { revoked: ["demo@*"] } });
  const { outcome, plugin } = demo();
  assert.equal(plugin?.enabled, false);
  assert.equal(plugin?.managedBlockReason, "Revoked by your administrator.");
  assert.deepEqual(plugin?.mcpServerNames, []);
  assert.deepEqual(Object.keys(outcome.mcpServers), []);
  assert.equal(outcome.hooks.PreToolUse, undefined);

  const overview = getOrvletPluginsOverview(context());
  const summary = overview.installedPlugins.find((entry) => entry.id === "demo@local-market");
  assert.equal(summary?.enabled, false);
  assert.equal(summary?.managedBlockReason, "Revoked by your administrator.");

  await assert.rejects(
    setOrvletPluginEnabled({ ...context(), plugin: "demo@local-market", enabled: true }),
    /Revoked by your administrator/u,
  );
  // Turning it off is always allowed.
  const off = await setOrvletPluginEnabled({ ...context(), plugin: "demo@local-market", enabled: false });
  assert.equal(off.enabled, false);

  // Lifting the revocation restores the user's own choice (off, as they just set it).
  await setRequirements(undefined);
  assert.equal(demo().plugin?.enabled, false);
  const on = await setOrvletPluginEnabled({ ...context(), plugin: "demo@local-market", enabled: true });
  assert.equal(on.enabled, true);
  assert.equal(demo().plugin?.enabled, true);
});

test("an allowed list approves plugins per role; unapproved plugins are not installed", async () => {
  await setRequirements({
    version: 1,
    plugins: {
      role: "designer",
      allowed: [{ id: "demo@local-market" }, { id: "other@local-market", roles: ["developer"] }],
    },
  });
  assert.equal(demo().plugin?.enabled, true);
  const refused = await installReviewedPlugin({
    marketplace: "local-market",
    pluginName: "other",
    ...context(),
  });
  assert.deepEqual(refused.installedPlugins, []);
  assert.equal(refused.diagnostics[0]?.code, "plugin_blocked_by_administrator");
  assert.equal(
    refused.diagnostics[0]?.message,
    "Not approved by your administrator for the role “designer”.",
  );
  assert.equal(listOrvletPlugins(context()).plugins.some((plugin) => plugin.id === "other@local-market"), false);

  await setRequirements({
    version: 1,
    plugins: {
      role: "developer",
      allowed: [{ id: "demo@local-market" }, { id: "other@local-market", roles: ["developer"] }],
    },
  });
  const accepted = await installReviewedPlugin({
    marketplace: "local-market",
    pluginName: "other",
    ...context(),
  });
  assert.deepEqual(accepted.diagnostics, []);
  assert.equal(
    listOrvletPlugins(context()).plugins.find((plugin) => plugin.id === "other@local-market")?.enabled,
    true,
  );
});

test("an invalid requirements file fails closed: no plugin is approved", async () => {
  await setRequirements("{ not json");
  const { plugin } = demo();
  assert.equal(plugin?.enabled, false);
  assert.equal(plugin?.managedBlockReason, "Not approved by your administrator.");
});

test("a team marketplace from the policy is declared and its plugins can be installed", async () => {
  await setRequirements({
    version: 1,
    plugins: { teamMarketplaces: { "team-market": { source: "directory", path: teamMarketplaceDir } } },
  });
  const before = getOrvletPluginsOverview(context());
  assert.ok(before.marketplaces.some((marketplace) => marketplace.id === "team-market"));
  const installed = await installReviewedPlugin({
    marketplace: "team-market",
    pluginName: "team-tool",
    ...context(),
  });
  assert.deepEqual(installed.diagnostics, []);
  assert.equal(
    listOrvletPlugins(context()).plugins.find((plugin) => plugin.id === "team-tool@team-market")?.enabled,
    true,
  );
});
