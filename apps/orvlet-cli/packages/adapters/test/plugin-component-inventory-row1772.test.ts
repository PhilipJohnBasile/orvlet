// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/plugin-component-inventory-row1772.test.ts
// specs/plugin-component-inventory.md (row 1772): the component groups of a plugin folder include
// its language servers (manifest `lspServers` or a `.lsp.json` file), next to commands, agents,
// skills, hooks and MCP servers. Reading starts nothing.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { enumeratePluginComponents } from "../src/plugins/plugin-components.ts";

async function pluginFolder(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-plugin-inventory-"));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("a plugin lists commands, agents, skills, hooks, MCP servers and language servers", async () => {
  const manifest = {
    name: "ship",
    hooks: { PreToolUse: [] },
    mcpServers: { tracker: { command: "node" } },
    lspServers: { rustlang: { command: "rust-analyzer" } },
  };
  const folder = await pluginFolder({
    "commands/ship.md": "---\ndescription: Run the release checklist.\n---\nShip.\n",
    "agents/reviewer.md": "---\nname: reviewer\ndescription: Reviews a pull request.\n---\nReview.\n",
    "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Ship a release.\n---\nDeploy.\n",
    ".lsp.json": JSON.stringify({ pylang: { command: "pyright-langserver" } }),
  });
  try {
    const groups = enumeratePluginComponents(folder.root, manifest as never);
    const byKind = Object.fromEntries(groups.map((group) => [group.kind, group.items.map((item) => item.name)]));
    assert.deepEqual(byKind.command, ["ship"]);
    assert.deepEqual(byKind.agent, ["reviewer"]);
    assert.deepEqual(byKind.skill, ["deploy"]);
    assert.deepEqual(byKind.hook, ["PreToolUse"]);
    assert.deepEqual(byKind.mcp, ["tracker"]);
    assert.deepEqual(byKind.lsp, ["rustlang", "pylang"], "manifest servers, then .lsp.json servers");
    assert.deepEqual(groups.find((group) => group.kind === "lsp")!.items[0], { name: "rustlang", description: "rust-analyzer" });
  } finally {
    await folder.cleanup();
  }
});

test("no language servers, an unreadable .lsp.json and repeated names add nothing wrong", async () => {
  const folder = await pluginFolder({ ".lsp.json": "{not json" });
  try {
    assert.deepEqual(enumeratePluginComponents(folder.root, { name: "plain" } as never), []);
    const duplicate = enumeratePluginComponents(folder.root, { name: "x", lspServers: { a: { command: "a" } } } as never);
    assert.deepEqual(duplicate.find((group) => group.kind === "lsp")!.items, [{ name: "a", description: "a" }]);
  } finally {
    await folder.cleanup();
  }
});
