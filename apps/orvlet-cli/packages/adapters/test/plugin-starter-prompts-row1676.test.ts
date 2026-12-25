// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/plugin-starter-prompts-row1676.test.ts
// specs/plugin-starter-prompts.md (row 1676): normalization of manifest starter prompts and the
// loader keeping the valid entries of a real plugin folder.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPluginMetadata, readManifest } from "../src/plugins/plugin-loader.ts";
import { normalizePluginStarterPrompts } from "../src/plugins/starter-prompts.ts";

test("valid prompts are kept in order, at most six; invalid entries are dropped", () => {
  assert.equal(normalizePluginStarterPrompts(undefined), undefined);
  assert.equal(normalizePluginStarterPrompts("Summarize"), undefined);
  assert.equal(normalizePluginStarterPrompts([1, "", "   "]), undefined);
  assert.deepEqual(
    normalizePluginStarterPrompts([
      "  Summarize today's notes  ",
      42,
      "Line one\nLine two",
      "Bell \u0007",
      "x".repeat(301),
      "Summarize today's notes",
      "Find notes about the launch",
    ]),
    ["Summarize today's notes", "Find notes about the launch"],
  );
  const many = normalizePluginStarterPrompts(Array.from({ length: 9 }, (_, index) => `Prompt ${index}`));
  assert.deepEqual(many, ["Prompt 0", "Prompt 1", "Prompt 2", "Prompt 3", "Prompt 4", "Prompt 5"]);
});

test("a plugin folder's manifest starter prompts reach the plugin metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-starter-prompts-"));
  try {
    await mkdir(join(root, ".orvlet-plugin"), { recursive: true });
    const manifestPath = join(root, ".orvlet-plugin", "plugin.json");
    await writeFile(
      manifestPath,
      JSON.stringify({ name: "notes", version: "1.0.0", starterPrompts: ["Summarize today's notes", { text: "bad" }, "Find notes about the launch"] }),
    );
    const diagnostics: never[] = [];
    const manifest = readManifest(manifestPath, diagnostics);
    assert.ok(manifest);
    const metadata = createPluginMetadata(
      { id: "notes@local", manifest, manifestPath, marketplace: "local", rootPath: root, source: "local" } as never,
      { commandRoots: [], skillRoots: [], mcpServers: {}, hookDetails: [], skillCount: 0 } as never,
      join(root, "data"),
      true,
      [],
      {},
    );
    assert.deepEqual(metadata.starterPrompts, ["Summarize today's notes", "Find notes about the launch"]);
    assert.deepEqual(diagnostics, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
