// Run with: pnpm exec tsx --test packages/services/test/setupShare.row1654.test.ts
// Row 1654 (specs/share-my-setup.md): an exported setup with an MCP server API key carries no
// key, every file is previewed, the folder passes the plugin content review scan, and a second
// profile's plugin loader reads its skills, hooks and MCP server back.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { scanContentForReview } from "../../shared/src/node/pluginContentReview.ts";
import {
  planSetupShareExport,
  readSharedSetupPermissionRules,
  writeSetupShareExport,
  type SetupShareSelection,
} from "../src/setup-share/setupShare.ts";
import { loadPlugin, readManifest, findManifest } from "../../../apps/orvlet-cli/packages/adapters/src/plugins/plugin-loader.ts";
import { enumeratePluginComponents } from "../../../apps/orvlet-cli/packages/adapters/src/plugins/plugin-components.ts";
import { parseMarketplaceSourceInput } from "../../../apps/orvlet-cli/packages/adapters/src/plugins/marketplace-source-fields.ts";
import { findMarketplaceManifestPath, parseRequiredMarketplaceManifest } from "../../../apps/orvlet-cli/packages/adapters/src/plugins/marketplace-manifest.ts";
import { resolveRelativePluginSource } from "../../../apps/orvlet-cli/packages/adapters/src/plugins/marketplace-sources.ts";

const API_KEY = "sk-live-0123456789abcdefghijklmnopqrstuv";
const GITHUB_TOKEN = "ghp_0123456789abcdefghijklmnopqrstuvwxyzAB";

const selection: SetupShareSelection = {
  name: "team-setup",
  description: "How we work on the payments service",
  author: "Tester",
  instructions: [{ name: "AGENTS", content: "Run the tests before every commit.\n" }],
  skills: [
    {
      name: "Release Notes",
      files: [
        { path: "SKILL.md", content: "---\nname: release-notes\ndescription: Draft release notes from merged changes\n---\nUse git log.\n" },
        { path: "../escape.md", content: "x" },
        { path: "sessions/2026-10-20.jsonl", content: "{\"role\":\"user\"}" },
      ],
    },
  ],
  mcpServers: {
    search: {
      command: "npx",
      args: ["-y", "search-mcp", `--api-key=${API_KEY}`],
      env: { SEARCH_API_KEY: API_KEY, REGION: "eu" },
    },
    github: { type: "http", url: "https://api.example.com/mcp?token=abc123&team=core", headers: { Authorization: `Bearer ${GITHUB_TOKEN}` } },
  },
  hooks: { hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: `notify --key ${GITHUB_TOKEN}` }] }] } },
  permissionRules: { allow: ["Bash(pnpm test:*)"], deny: ["Bash(rm -rf:*)"] },
};

test("the plan previews every file and carries no secret value", () => {
  const plan = planSetupShareExport(selection);
  const paths = plan.files.map((file) => file.path).sort();
  assert.deepEqual(paths, [
    ".mcp.json",
    ".orvlet-plugin/plugin.json",
    "README.md",
    "hooks/hooks.json",
    "marketplace.json",
    "setup/instructions/agents.md",
    "setup/permission-rules.json",
    "skills/release-notes/SKILL.md",
  ]);
  const all = plan.files.map((file) => file.content).join("\n");
  for (const secret of [API_KEY, GITHUB_TOKEN, "abc123"]) assert.equal(all.includes(secret), false, secret);
  const mcp = JSON.parse(plan.files.find((file) => file.path === ".mcp.json")!.content);
  assert.equal(mcp.mcpServers.search.env.SEARCH_API_KEY, "${ORVLET_SETUP_SEARCH_SEARCH_API_KEY}");
  assert.equal(mcp.mcpServers.search.env.REGION, "eu");
  assert.equal(mcp.mcpServers.search.args[2], "--api-key=${ORVLET_SETUP_SEARCH_API_KEY}");
  assert.equal(mcp.mcpServers.github.headers.Authorization, "Bearer ${ORVLET_SETUP_GITHUB_AUTHORIZATION}");
  assert.match(mcp.mcpServers.github.url, /token=\$\{ORVLET_SETUP_GITHUB_TOKEN\}&team=core/u);
  assert.ok(plan.placeholders.includes("ORVLET_SETUP_SEARCH_SEARCH_API_KEY"));
  assert.ok(plan.removedSecrets.some((entry) => entry === "mcp:search env.SEARCH_API_KEY"));
  assert.deepEqual(plan.excluded.map((entry) => entry.reason).sort(), ["looks like a transcript or history file", "path leaves the skill folder"]);
  const readme = plan.files.find((file) => file.path === "README.md")!.content;
  assert.match(readme, /ORVLET_SETUP_SEARCH_SEARCH_API_KEY/u);
  assert.match(readme, /Permission rules \(proposed, not applied\)/u);
  assert.throws(() => planSetupShareExport({ ...selection, name: "Bad Name" }), /lowercase/u);
});

test("the written folder passes the content scan and loads as a plugin in another profile", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-share-setup-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const plan = planSetupShareExport(selection);
  const { folder } = await writeSetupShareExport(plan, base);
  assert.equal(folder, join(base, "team-setup-setup"));
  const second = await writeSetupShareExport(plan, base);
  assert.equal(second.folder, join(base, "team-setup-setup-2"), "never overwrites");

  const scan = await scanContentForReview(folder);
  assert.equal(scan.complete, true);
  assert.equal(scan.issues.length, 0);
  assert.equal(scan.files.length, plan.files.length);
  for (const file of scan.files) {
    const bytes = await readFile(join(folder, file.path), "utf8");
    assert.equal(bytes.includes(API_KEY) || bytes.includes(GITHUB_TOKEN), false, file.path);
  }

  const diagnostics: never[] = [];
  const manifestPath = findManifest(folder);
  assert.ok(manifestPath);
  const manifest = readManifest(manifestPath!, diagnostics);
  assert.equal(manifest?.name, "team-setup");
  const loaded = loadPlugin({ rootPath: folder, marketplace: "local", source: "local" } as never, diagnostics);
  assert.ok(loaded);
  const groups = enumeratePluginComponents(folder, manifest, { diagnostics, loaded: loaded! });
  const kinds = Object.fromEntries(groups.map((group) => [group.kind, group.items.map((item) => item.name)]));
  assert.deepEqual(kinds.skill, ["release-notes"]);
  assert.deepEqual([...(kinds.mcp ?? [])].sort(), ["github", "search"]);
  assert.ok((kinds.hook ?? []).length >= 1);
  assert.deepEqual(await readSharedSetupPermissionRules(folder), {
    version: 1,
    allow: ["Bash(pnpm test:*)"],
    ask: [],
    deny: ["Bash(rm -rf:*)"],
  });
  assert.ok((await readdir(join(folder, "skills"))).includes("release-notes"));
  // The folder is also a one-plugin catalog, so it can be added as a local plugin source as is.
  const source = await parseMarketplaceSourceInput(folder);
  assert.deepEqual(source, { source: "directory", path: folder });
  const catalog = parseRequiredMarketplaceManifest(JSON.parse(await readFile(findMarketplaceManifestPath(folder)!, "utf8")));
  assert.equal(catalog.name, "team-setup-setup");
  assert.equal(resolveRelativePluginSource(folder, folder, String(catalog.plugins[0]!.source)), folder);
});
