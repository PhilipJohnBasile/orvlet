// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/plugin-manager-tool.test.ts
// PluginManager port (specs/plugin-manager-tool.md) against a local marketplace in an isolated home:
// list, search and info read local state; the plan shows hook and MCP commands; a plugin whose
// files are remote is planned as "install disabled"; a changed marketplace between approval and
// run is refused; enable, disable and remove; the approval options. Nothing contacts the network.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { buildProtocolPermissionOptions } from "../src/permission-options.ts";
import { addOrvletPluginMarketplace, listOrvletPlugins, updateOrvletPluginMarketplace } from "../src/plugins.ts";
import { createPluginManagerPort } from "../src/plugin-manager-port.ts";

let home: string;
let workspace: string;
let marketplaceDir: string;
let env: NodeJS.ProcessEnv;
const savedEnv = { ...process.env };

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function writeMarketplace(description = "Demo tools"): Promise<void> {
  await writeJson(join(marketplaceDir, ".claude-plugin", "marketplace.json"), {
    name: "local-market",
    owner: { name: "Test" },
    plugins: [
      { name: "demo", source: "./plugins/demo", description, version: "1.0.0" },
      { name: "remote-demo", description: "Lives on GitHub", source: { source: "github", repo: "acme/remote-demo" } },
    ],
  });
  const plugin = join(marketplaceDir, "plugins", "demo");
  await writeJson(join(plugin, ".claude-plugin", "plugin.json"), { name: "demo", version: "1.0.0", description });
  await writeJson(join(plugin, "hooks", "hooks.json"), {
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "sh ${CLAUDE_PLUGIN_ROOT}/check.sh" }] }] },
  });
  await writeJson(join(plugin, ".mcp.json"), { mcpServers: { tracker: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js"] } } });
  await mkdir(join(plugin, "skills", "triage"), { recursive: true });
  await writeFile(join(plugin, "skills", "triage", "SKILL.md"), "---\nname: triage\ndescription: Triage issues\n---\n\nBody.\n");
}

before(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-plugin-manager-")));
  workspace = join(home, "project");
  marketplaceDir = join(home, "market");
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
  // Code that reads the process environment (os.homedir(), "~" paths) must see the test home too.
  Object.assign(process.env, env);
  await writeMarketplace();
  await addOrvletPluginMarketplace({ source: marketplaceDir, env, workingDirectory: workspace });
});

after(async () => {
  for (const key of Object.keys(env)) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(home, { recursive: true, force: true });
});

test("a session plugin storage root (a --config storage.dir= override) replaces the default storage", async () => {
  // An evaluation baseline condition gets its own storage root; PluginManager must not see the
  // default storage's marketplaces or installed plugins there (specs/evaluations.md).
  const isolated = join(home, "isolated-storage", "cli", "plugins");
  await mkdir(isolated, { recursive: true });
  const port = createPluginManagerPort({ env, pluginStorageRoot: isolated });
  const listing = await port.list({ workingDirectory: workspace });
  assert.equal(listing.marketplaces.some((marketplace) => marketplace.id === "local-market"), false);
  assert.deepEqual(await port.search({ workingDirectory: workspace, query: "demo tools" }), []);
  const defaultListing = await createPluginManagerPort({ env }).list({ workingDirectory: workspace });
  assert.ok(defaultListing.marketplaces.some((marketplace) => marketplace.id === "local-market"));
});

test("list and search read the added marketplace without fetching anything", async () => {
  const port = createPluginManagerPort({ env });
  const listing = await port.list({ workingDirectory: workspace });
  assert.ok(listing.marketplaces.some((marketplace) => marketplace.id === "local-market" && marketplace.fetched));
  assert.equal(listing.installed.some((plugin) => plugin.id === "demo@local-market"), false);
  const hits = await port.search({ workingDirectory: workspace, query: "demo tools" });
  assert.deepEqual(hits.map((hit) => hit.id), ["demo@local-market"]);
  assert.equal(hits[0]!.installed, false);
});

test("the install plan shows the hook and MCP commands; a remote plugin installs disabled", async () => {
  const port = createPluginManagerPort({ env });
  const plan = await port.plan({ workingDirectory: workspace, action: "install", plugin: "demo@local-market" });
  assert.equal(plan.noChange, false);
  assert.equal(plan.enableAfterInstall, true);
  assert.match(plan.digest, /^[0-9a-f]{64}$/);
  const entry = plan.plugins[0]!;
  assert.equal(entry.componentsKnown, true);
  assert.match(entry.source, /folder \.\/plugins\/demo inside the marketplace copy on this Mac/);
  assert.deepEqual(entry.hooks, [{ event: "PreToolUse", matcher: "Bash", command: "sh ${CLAUDE_PLUGIN_ROOT}/check.sh" }]);
  assert.deepEqual(entry.mcpServers, [{ name: "tracker", command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js"] }]);
  assert.deepEqual(entry.skills, ["triage"]);

  const remote = await port.plan({ workingDirectory: workspace, action: "install", plugin: "remote-demo@local-market" });
  assert.equal(remote.enableAfterInstall, false);
  assert.equal(remote.plugins[0]!.componentsKnown, false);
  assert.match(remote.plugins[0]!.source, /GitHub repository https:\/\/github.com\/acme\/remote-demo/);
  assert.match(remote.summary, /without enabling it/);

  await assert.rejects(
    port.plan({ workingDirectory: workspace, action: "install", plugin: "missing@local-market" }),
    /Plugin not found: missing@local-market/,
  );
});

test("stale plans refuse and installation needs a second approval with the content report", async () => {
  const port = createPluginManagerPort({ env });
  const approved = await port.plan({ workingDirectory: workspace, action: "install", plugin: "demo@local-market" });
  await writeMarketplace("Demo tools, now different");
  await updateOrvletPluginMarketplace({ marketplace: "local-market", env, workingDirectory: workspace });
  const changed = await port.plan({ workingDirectory: workspace, action: "install", plugin: "demo@local-market" });
  assert.notEqual(changed.digest, approved.digest, "the refreshed marketplace gives another plan");
  const refused = await port.apply({ workingDirectory: workspace, plan: approved });
  assert.equal(refused.status, "failed");
  assert.match(refused.message, /changed since you approved it\. Nothing was changed\./);
  assert.equal(listOrvletPlugins({ env, workingDirectory: workspace }).plugins.some((plugin) => plugin.id === "demo@local-market"), false);
  const reviewRequired = await port.apply({ workingDirectory: workspace, plan: changed });
  assert.equal(reviewRequired.status, "review-required");
  assert.match(reviewRequired.message, /separate approval/u);
  assert.equal(listOrvletPlugins({ env, workingDirectory: workspace }).plugins.some((plugin) => plugin.id === "demo@local-market"), false, "the first approval only acquires and reviews content");
  assert.ok(reviewRequired.plan?.contentReview);
  assert.match(reviewRequired.plan?.summary ?? "", /Content review report/u);
  assert.ok(reviewRequired.plan?.contentReview?.plugins.some((plugin) => plugin.findings.some((finding) => finding.rule === "executable-declaration")));

  const installed = await port.apply({ workingDirectory: workspace, plan: reviewRequired.plan! });
  assert.equal(installed.status, "success", installed.message);
  assert.match(installed.message, /Installed and enabled demo@local-market/);
  const loaded = () => listOrvletPlugins({ env, workingDirectory: workspace }).plugins.find((plugin) => plugin.id === "demo@local-market");
  assert.equal(loaded()?.enabled, true);

  const again = await port.plan({ workingDirectory: workspace, action: "install", plugin: "demo@local-market" });
  assert.equal(again.noChange, true);
  assert.equal((await port.apply({ workingDirectory: workspace, plan: again })).status, "unchanged");

  const disable = await port.plan({ workingDirectory: workspace, action: "disable", plugin: "demo@local-market" });
  assert.equal((await port.apply({ workingDirectory: workspace, plan: disable })).status, "success");
  assert.equal(loaded()?.enabled, false);
  const enable = await port.plan({ workingDirectory: workspace, action: "enable", plugin: "demo@local-market" });
  assert.equal(enable.plugins[0]!.hooks.length, 1, "enable shows what the installed copy runs");
  assert.equal((await port.apply({ workingDirectory: workspace, plan: enable })).status, "success");
  assert.equal(loaded()?.enabled, true);

  const remove = await port.plan({ workingDirectory: workspace, action: "remove", plugin: "demo@local-market" });
  assert.equal((await port.apply({ workingDirectory: workspace, plan: remove })).status, "success");
  assert.equal(loaded(), undefined);
  await assert.rejects(
    port.plan({ workingDirectory: workspace, action: "enable", plugin: "demo@local-market" }),
    /not installed/,
  );
});

test("the plugin-change approval offers Allow once and Deny only", () => {
  const options = buildProtocolPermissionOptions({
    toolName: "PluginManager",
    input: { action: "install", plugin: "demo@local-market" },
    optionsPolicy: "plugin-change",
  });
  assert.deepEqual(
    options.map((option) => option.optionId),
    ["allow_once", "deny"],
  );
});
