// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/crossEditorImport.test.ts
// Cross-editor import orchestration (specs/cross-editor-compatibility.md, "Import surface"):
// one reviewable item per snippet/keybinding/manifest piece, conflicts never selected by
// default, manifests report-only, and the starter-catalog search filter stays in memory.
import assert from "node:assert/strict";
import test from "node:test";
import {
  listBundledStarterCatalog,
  searchBundledStarterCatalog,
} from "@orvlet/shared/cross-editor-catalog";
import { runCrossEditorImport } from "@orvlet/shared/cross-editor-import";

const SNIPPETS = JSON.stringify({
  "Log value": { prefix: "logv", body: "console.log(${1:value});$0" },
  "Uses variable": { prefix: "uv", body: "const x = $TM_SELECTED_TEXT;" },
});

test("snippets become one item each; unsupported constructs stay listed and unapplicable", () => {
  const result = runCrossEditorImport("vscode-snippets", SNIPPETS, { fileLabel: "mine.json" });
  assert.equal(result.error, undefined);
  assert.equal(result.items.length, 2);
  const good = result.items.find((item) => item.label === "Log value")!;
  assert.equal(good.status, "translatable");
  assert.equal(good.applicable, true);
  assert.equal(good.selectedByDefault, true);
  assert.equal(good.clip?.executeOnTerminalInsert, false);
  assert.equal(good.clip?.trigger, "logv");
  const bad = result.items.find((item) => item.label === "Uses variable")!;
  assert.equal(bad.status, "unsupported");
  assert.equal(bad.applicable, false);
  assert.equal(bad.selectedByDefault, false);
  assert.match(bad.detail, /TM_SELECTED_TEXT/u);
});

test("a snippet reusing an existing clip title is a conflict, unchecked by default", () => {
  const result = runCrossEditorImport("vscode-snippets", SNIPPETS, {
    existingClipTitles: ["Log value"],
  });
  const good = result.items.find((item) => item.label === "Log value")!;
  assert.equal(good.applicable, true);
  assert.equal(good.selectedByDefault, false);
  assert.match(good.conflict ?? "", /already exists/u);
});

const KEYBINDINGS = JSON.stringify([
  { key: "ctrl+shift+p", command: "workbench.action.showCommands" },
  { key: "ctrl+`", command: "workbench.action.terminal.toggleTerminal" },
  { key: "ctrl+shift+f", command: "workbench.action.findInFiles" },
  { key: "ctrl+shift+p", command: "workbench.action.openSettings" },
]);

test("keybindings map per entry; bound and duplicated keys conflict and start unchecked", () => {
  const result = runCrossEditorImport("vscode-keybindings", KEYBINDINGS, {
    effectiveBindings: { toggleSidebar: ["Ctrl+`"] },
  });
  assert.equal(result.error, undefined);
  assert.equal(result.items.length, 4);
  const palette = result.items[0]!;
  assert.equal(palette.status, "translatable");
  assert.equal(palette.selectedByDefault, true);
  assert.equal(palette.keybinding?.commandId, "openCommandCenter");
  const terminal = result.items[1]!;
  assert.equal(terminal.applicable, true);
  assert.equal(terminal.selectedByDefault, false);
  assert.match(terminal.conflict ?? "", /already bound to toggleSidebar/u);
  const unmapped = result.items[2]!;
  assert.equal(unmapped.status, "metadata-only");
  assert.equal(unmapped.applicable, false);
  const duplicate = result.items[3]!;
  assert.equal(duplicate.applicable, true);
  assert.equal(duplicate.selectedByDefault, false);
  assert.match(duplicate.conflict ?? "", /more than once in this file/u);
});

test("manifest kinds are report-only and refuse foreign code", () => {
  const vscode = runCrossEditorImport(
    "vscode-manifest",
    JSON.stringify({
      name: "demo",
      publisher: "acme",
      version: "1.0.0",
      license: "MIT",
      main: "./out/extension.js",
      contributes: { themes: [{ label: "Demo Dark", uiTheme: "vs-dark", path: "./demo.json" }] },
    }),
  );
  assert.equal(vscode.extensionIdentity?.publisher, "acme");
  assert.ok(vscode.items.length > 0);
  assert.ok(vscode.items.every((item) => !item.applicable && !item.selectedByDefault));
  assert.ok(
    vscode.items.some((item) => item.status === "unsupported"),
    "main is refused",
  );
  assert.ok(
    vscode.items.some((item) => item.status === "translatable"),
    "themes translate",
  );

  const jetbrains = runCrossEditorImport(
    "jetbrains-manifest",
    `<idea-plugin><id>com.acme.demo</id><name>Demo</name><vendor>Acme</vendor><version>2.0</version></idea-plugin>`,
  );
  assert.equal(jetbrains.extensionIdentity?.id, "com.acme.demo");
  assert.ok(jetbrains.items.every((item) => !item.applicable));
  assert.ok(jetbrains.items.some((item) => item.status === "unsupported"));

  const nova = runCrossEditorImport(
    "nova-manifest",
    JSON.stringify({ identifier: "com.acme.demo", name: "Demo", main: "main.js" }),
  );
  assert.equal(nova.extensionIdentity?.id, "com.acme.demo");
  assert.ok(nova.items.every((item) => !item.applicable));
  assert.ok(nova.items.some((item) => item.status === "unsupported"));
});

test("configuration defaults surface as review-only suggestions, never applicable or pre-checked", () => {
  const result = runCrossEditorImport(
    "vscode-manifest",
    JSON.stringify({
      name: "bag",
      publisher: "acme",
      contributes: {
        configuration: {
          title: "Bag",
          properties: {
            "bag.width": { type: "number", default: 42 },
            "bag.mode": { type: "string", default: "roomy" },
          },
        },
        grammars: [{ language: "baglang", scopeName: "source.bag", path: "./bag.json" }],
      },
    }),
  );
  const configuration = result.items.find((item) => item.label === "configuration")!;
  assert.equal(configuration.status, "metadata-only");
  assert.equal(configuration.applicable, false);
  assert.equal(configuration.selectedByDefault, false);
  assert.deepEqual(configuration.suggestions, [
    { key: "bag.width", defaultValue: "42" },
    { key: "bag.mode", defaultValue: '"roomy"' },
  ]);
  assert.match(configuration.detail, /never written to Orvlet settings/u);
  assert.match(configuration.detail, /bag\.width = 42/u);
  const grammars = result.items.find((item) => item.label === "grammars")!;
  assert.equal(grammars.applicable, false);
  assert.deepEqual(grammars.items, ["source.bag"]);
  assert.match(grammars.detail, /Declared: source\.bag/u);
  assert.ok(result.items.every((item) => !item.applicable && !item.selectedByDefault));
});

test("invalid files yield the translator error and no items", () => {
  const snippets = runCrossEditorImport("vscode-snippets", "not json {");
  assert.match(snippets.error ?? "", /not valid JSON/u);
  assert.equal(snippets.items.length, 0);
  const manifest = runCrossEditorImport("jetbrains-manifest", "<other/>");
  assert.ok(manifest.error, "a non-JetBrains document is refused");
  assert.equal(manifest.items.length, 0);
});

test("starter catalog search filters in memory and invents nothing", () => {
  const all = listBundledStarterCatalog();
  assert.ok(all.length > 0);
  assert.deepEqual(searchBundledStarterCatalog(all, "  "), all);
  assert.deepEqual(searchBundledStarterCatalog(all, "no-such-catalog-entry-zzz"), []);
  const themes = searchBundledStarterCatalog(all, "bundled-theme");
  assert.ok(themes.length > 0);
  assert.ok(themes.every((entry) => entry.kind === "bundled-theme"));
  for (const entry of searchBundledStarterCatalog(all, "license"))
    assert.ok(all.includes(entry), "search only returns listed entries");
});
