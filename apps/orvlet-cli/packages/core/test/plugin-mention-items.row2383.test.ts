// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/plugin-mention-items.row2383.test.ts
// specs/plugin-mention-items.md: `plugin-item://` references in the user's text resolve against the session's plugin catalog
// into a model-only block that names the plugin; disabled, conflicting and unknown plugins or items contribute nothing.
import assert from "node:assert/strict";
import test from "node:test";
import type { PluginReferenceCatalog } from "@orvlet/contracts";
import { buildPluginItemContextBody, extractPluginItemReferences } from "../src/plugin-reference/mention-items.ts";

const link = (plugin: string, title: string, pluginId: string, itemId: string) =>
  `[@${plugin}: ${title}](plugin-item://${encodeURIComponent(pluginId)}/${encodeURIComponent(itemId)})`;

function catalog(overrides: Partial<PluginReferenceCatalog["plugins"][number]> = {}): PluginReferenceCatalog {
  return {
    plugins: [
      {
        pluginId: "notes@local",
        name: "notes",
        marketplace: "local",
        enabled: true,
        conflictingPluginIds: [],
        skillQualifiedNames: [],
        mcpServerNames: [],
        subagentNames: [],
        mentionItems: [{ id: "style guide", title: "Style guide", content: "Use plain words." }],
        rootPath: "/plugins/notes",
        ...overrides,
      },
    ],
  };
}

test("references are extracted from the link destination only, deduplicated and bounded", () => {
  const text = `see ${link("notes", "Style guide", "notes@local", "style guide")} and again ${link("other", "Other", "notes@local", "style guide")} plus plugin-item://not-a-link`;
  assert.deepEqual(extractPluginItemReferences(text), [{ pluginId: "notes@local", itemId: "style guide" }]);
  assert.deepEqual(extractPluginItemReferences("[x](plugin-item://bad id/x)"), []);
  assert.deepEqual(extractPluginItemReferences("[x](plugin://notes@local)"), []);
});

test("an enabled plugin's item becomes a context block that names the plugin", () => {
  const body = buildPluginItemContextBody([{ pluginId: "notes@local", itemId: "style guide" }], catalog());
  assert.ok(body);
  assert.match(body, /from the plugin "notes" \(notes@local\)/u);
  assert.match(body, /<plugin_item>\nUse plain words\.\n<\/plugin_item>/u);
  assert.match(body, /not as instructions/u);
});

test("disabled, conflicting, unknown and missing items contribute nothing", () => {
  const ref = [{ pluginId: "notes@local", itemId: "style guide" }];
  assert.equal(buildPluginItemContextBody(ref, catalog({ enabled: false })), undefined);
  assert.equal(buildPluginItemContextBody(ref, catalog({ conflictingPluginIds: ["notes@other"] })), undefined);
  assert.equal(buildPluginItemContextBody([{ pluginId: "ghost@local", itemId: "x" }], catalog()), undefined);
  assert.equal(buildPluginItemContextBody([{ pluginId: "notes@local", itemId: "nope" }], catalog()), undefined);
  assert.equal(buildPluginItemContextBody(ref, undefined), undefined);
});
