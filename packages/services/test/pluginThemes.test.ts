// Run with: pnpm exec tsx --test packages/services/test/pluginThemes.test.ts
// specs/plugin-sources.md "Plugin color themes": enabled plugins' themes/*.json are listed, validated
// with the user theme schema, bounded and contained in the plugin folder.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPluginManagementService } from "../src/plugins/pluginManagementService.js";
import { MAX_PLUGIN_THEME_FILES, readPluginThemes } from "../src/plugins/pluginThemes.js";

async function pluginRoot(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-plugin-themes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const plugin = join(root, "plugin");
  await mkdir(join(plugin, "themes"), { recursive: true });
  return { root, plugin };
}

test("valid, invalid, oversized and escaping theme files", async (t) => {
  const { root, plugin } = await pluginRoot(t);
  await writeFile(join(plugin, "themes", "a-night.json"), JSON.stringify({ name: "Night", dark: { background: "#011627" } }));
  await writeFile(join(plugin, "themes", "b-bad.json"), JSON.stringify({ name: "Bad", dark: { background: "url(x)" } }));
  await writeFile(join(plugin, "themes", "c-big.json"), `{"name":"Big","light":{},"x":"${"x".repeat(70_000)}"}`);
  await writeFile(join(root, "outside.json"), JSON.stringify({ name: "Outside", dark: { background: "#000000" } }));
  await symlink(join(root, "outside.json"), join(plugin, "themes", "d-link.json"));
  await writeFile(join(plugin, "themes", "notes.txt"), "ignored");
  const themes = await readPluginThemes({ id: "p@m", name: "Plugin", rootPath: plugin });
  assert.deepEqual(
    themes.map((entry) => [entry.file, entry.theme?.name ?? null, Boolean(entry.error)]),
    [
      ["themes/a-night.json", "Night", false],
      ["themes/b-bad.json", null, true],
      ["themes/c-big.json", null, true],
      ["themes/d-link.json", null, true],
    ],
  );
  assert.match(themes[1]!.error!, /background/);
  assert.match(themes[3]!.error!, /leaves the plugin folder/);
});

test("a themes folder that leaves the plugin is ignored; at most 16 files", async (t) => {
  const { root, plugin } = await pluginRoot(t);
  const elsewhere = join(root, "elsewhere");
  await mkdir(elsewhere);
  await writeFile(join(elsewhere, "x.json"), JSON.stringify({ name: "X", dark: { background: "#000000" } }));
  const other = join(root, "other-plugin");
  await mkdir(other);
  await symlink(elsewhere, join(other, "themes"));
  assert.deepEqual(await readPluginThemes({ id: "o", name: "O", rootPath: other }), []);
  for (let index = 0; index < MAX_PLUGIN_THEME_FILES + 4; index += 1) {
    await writeFile(join(plugin, "themes", `t${String(index).padStart(2, "0")}.json`), JSON.stringify({ name: `T${index}`, light: { background: "#ffffff" } }));
  }
  assert.equal((await readPluginThemes({ id: "p", name: "P", rootPath: plugin })).length, MAX_PLUGIN_THEME_FILES);
});

test("only enabled plugins of the workspace are listed", async (t) => {
  const { plugin } = await pluginRoot(t);
  await writeFile(join(plugin, "themes", "night.json"), JSON.stringify({ name: "Night", dark: { background: "#011627" } }));
  const listed = {
    plugins: [
      { id: "on@m", name: "On", enabled: true, rootPath: plugin },
      { id: "off@m", name: "Off", enabled: false, rootPath: plugin },
      { id: "gone@m", name: "Gone", enabled: true, rootPath: plugin, packageStatus: "missing" },
    ],
    diagnostics: [],
  };
  const service = createPluginManagementService({ orvletAgentService: { listPlugins: async () => listed } as never });
  const result = await service.listPluginThemes!({ workspacePath: "/w" });
  assert.deepEqual(result.themes.map((entry) => `${entry.pluginId}:${entry.theme?.name}`), ["on@m:Night"]);
});
