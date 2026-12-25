// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/crossEditorTranslation.test.ts
// Cross-editor compatibility (specs/cross-editor-compatibility.md): VS Code/Cursor theme files
// translate into user color themes with a full report; extension manifests are classified as data.
import assert from "node:assert/strict";
import test from "node:test";
import {
  BUILT_IN_THEME_DEFINITIONS,
  checkThemeContrast,
  validateUserColorTheme,
} from "@orvlet/shared/color-themes";
import { translateVsCodeSnippetsFile } from "@orvlet/shared/cross-editor-addons";
import { EDITOR_ADDON_REGISTRIES, listBundledStarterCatalog } from "@orvlet/shared/cross-editor-catalog";
import { CURATED_STARTER_LISTINGS, isCuratedListingLicenseAllowed } from "@orvlet/shared/curated-starter-listings";
import {
  translateVsCodeKeybindings,
  translateVsCodeKeybindingsFile,
} from "@orvlet/shared/cross-editor-keybindings";
import {
  inspectJetBrainsPluginXml,
  inspectNovaExtensionManifest,
  inspectVsCodeExtensionManifest,
} from "@orvlet/shared/cross-editor-manifest";
import {
  translateJetBrainsThemeFile,
  translateJetBrainsUiThemeFile,
  translateNovaThemeFile,
  translateVsCodeThemeFile,
} from "@orvlet/shared/cross-editor-translation";
import {
  DEFAULT_CONTEXTUAL_CLIPS,
  isValidShortcutBinding,
  parseClipPlaceholders,
  renderClipWithValues,
  SHORTCUT_COMMANDS,
  SUGGESTED_PLUGIN_SOURCES,
} from "@orvlet/shared";

const DARK_THEME = {
  name: "Harbor Night",
  type: "dark",
  colors: {
    "editor.background": "#0d1726",
    "editor.foreground": "#d7e0ee",
    "sideBar.background": "#0a121f",
    "activityBar.background": "#081020",
    "titleBar.activeBackground": "#0a1424",
    "panel.background": "#0b1524",
    "editorWidget.background": "#12203a",
    "editorHoverWidget.background": "#16263f",
    "dropdown.background": "#12203a",
    "input.background": "#0b1524",
    "input.border": "#2a3c5c",
    descriptionForeground: "#93a5c0",
    "editorLineNumber.foreground": "#5d7396",
    "sideBar.border": "#1e2c47",
    focusBorder: "#6ea8ff",
    "button.background": "#6ea8ff",
    "button.foreground": "#0a1424",
    "textLink.foreground": "#82baff",
    "editorError.foreground": "#ff6b6b",
    "editorWarning.foreground": "#ffb86b",
    "list.hoverBackground": "#16263f",
    "list.activeSelectionBackground": "#1d3252",
    "editor.findMatchBackground": "#5c4a1d",
    "diffEditor.insertedTextBackground": "#12361f",
    "terminal.ansiRed": "#ff6b6b",
    "terminal.ansiGreen": "#3ddc84",
    "terminal.ansiYellow": "#ffd479",
    "terminal.ansiBlue": "#82baff",
    "minimap.background": "#0d1726",
  },
  tokenColors: [
    { scope: ["comment"], settings: { foreground: "#5d7396", fontStyle: "italic" } },
    { scope: ["string"], settings: { foreground: "#3ddc84" } },
  ],
  semanticTokenColors: { enumMember: { foreground: "#82baff" } },
};

test("a dark VS Code theme becomes a valid dark-only user theme", () => {
  const result = translateVsCodeThemeFile(JSON.stringify(DARK_THEME), {
    fileLabel: "harbor-night.json",
    publisher: "Example Author",
    license: "MIT",
  });
  assert.equal(result.error, undefined);
  assert.ok(result.theme);
  assert.equal(result.theme.name, "Harbor Night");
  assert.equal(result.theme.light, undefined);
  assert.equal(result.theme.dark?.background, "#0d1726");
  assert.equal(result.theme.dark?.foreground, "#d7e0ee");
  assert.equal(result.theme.dark?.sidebar, "#0a121f");
  assert.equal(result.theme.dark?.primary, "#6ea8ff");
  assert.equal(result.theme.dark?.ring, "#6ea8ff");
  assert.equal(result.theme.dark?.["terminal-red"], "#ff6b6b");
  assert.equal(result.theme.dark?.brand, "#82baff");
  assert.ok(validateUserColorTheme(result.theme).ok);
  assert.deepEqual(checkThemeContrast(result.theme.dark ?? {}, "dark"), []);
  assert.equal(result.report.appearance, "dark");
  assert.deepEqual(result.report.provenance, {
    fileLabel: "harbor-night.json",
    publisher: "Example Author",
    license: "MIT",
    sourceName: "Harbor Night",
  });
  assert.ok(
    result.report.mapped.some(
      (entry) => entry.token === "background" && entry.from === "editor.background",
    ),
  );
  assert.ok(result.report.ignoredColorKeys.includes("minimap.background"));
  assert.equal(result.theme.dark?.["foreground-subtle"], "#93a5c0");
  assert.equal(result.theme.dark?.["syntax-comment"], "#5d7396");
  assert.equal(result.theme.dark?.["syntax-string"], "#3ddc84");
  assert.equal(result.theme.dark?.["syntax-constant"], "#82baff");
  assert.deepEqual(result.report.unsupported.map(({ kind, count }) => [kind, count]), [["tokenColorStyles", 1]]);
});

test("appearance comes from type, then uiTheme; an undeclared appearance is refused", () => {
  const light = translateVsCodeThemeFile(
    JSON.stringify({
      name: "Paper Light",
      colors: { "editor.background": "#fbfbf8", "editor.foreground": "#1c1c1c" },
    }),
    { uiTheme: "vs" },
  );
  assert.ok(light.theme?.light);
  assert.equal(light.theme.dark, undefined);
  const refused = translateVsCodeThemeFile(
    JSON.stringify({ name: "Mystery", colors: { "editor.background": "#000000" } }),
  );
  assert.equal(refused.theme, undefined);
  assert.match(refused.error ?? "", /does not declare its appearance/);
});

test("comments and trailing commas import; comment markers inside strings survive", () => {
  const jsonc = `{
    // A small dark theme.
    "name": "A // B",
    "type": "dark",
    /* workbench colors */
    "colors": {
      "editor.background": "#101418",
      "editor.foreground": "#dde3ea",
    },
  }`;
  const result = translateVsCodeThemeFile(jsonc);
  assert.equal(result.error, undefined);
  assert.equal(result.theme?.name, "A // B");
  assert.equal(result.theme?.dark?.background, "#101418");
});

test("invalid colors are reported and skipped; the fallback chain still applies", () => {
  const result = translateVsCodeThemeFile(
    JSON.stringify({
      name: "Mixed",
      type: "dark",
      colors: {
        "editor.background": "url(https://example.invalid/x)",
        "editor.foreground": "not-a-color",
        foreground: "#e8e8e8",
        "sideBar.background": "#141414",
      },
    }),
  );
  assert.ok(result.theme);
  assert.equal(result.theme.dark?.background, undefined);
  assert.equal(result.theme.dark?.foreground, "#e8e8e8");
  assert.deepEqual(result.report.invalidColors, [
    { key: "editor.background", value: "url(https://example.invalid/x)" },
    { key: "editor.foreground", value: "not-a-color" },
  ]);
});

test("provenance is preserved, never invented; long names are shortened with a note", () => {
  const bare = translateVsCodeThemeFile(
    JSON.stringify({ name: "Bare", type: "light", colors: { "editor.background": "#ffffff" } }),
  );
  assert.equal(bare.report.provenance.license, undefined);
  assert.equal(bare.report.provenance.publisher, undefined);
  const longName = "L".repeat(80);
  const long = translateVsCodeThemeFile(
    JSON.stringify({ name: longName, type: "dark", colors: { "editor.background": "#000000" } }),
  );
  assert.equal(long.theme?.name.length, 60);
  assert.ok(long.report.notes.some((note) => note.includes("shortened")));
});

test("unusable files are refused with a reason and no theme", () => {
  for (const [text, pattern] of [
    ["{ not json", /not valid JSON/],
    [JSON.stringify({ name: "Empty", type: "dark" }), /no workbench colors/],
    [
      JSON.stringify({ name: "Alien", type: "dark", colors: { "minimap.background": "#000000" } }),
      /None of the theme's colors map/,
    ],
    [
      `{"name":"Big","type":"dark","colors":{},"pad":"${"x".repeat(300_000)}"}`,
      /larger than 256 KiB/,
    ],
  ] as const) {
    const result = translateVsCodeThemeFile(text);
    assert.equal(result.theme, undefined);
    assert.match(result.error ?? "", pattern);
  }
  const inherited = translateVsCodeThemeFile(
    JSON.stringify({
      name: "Child",
      type: "dark",
      include: "./base.json",
      colors: { "editor.background": "#101010" },
    }),
  );
  assert.ok(inherited.theme);
  assert.ok(
    inherited.report.unsupported.some(
      (piece) => piece.kind === "include" && piece.status === "unsupported",
    ),
  );
});

test("a theme-only extension manifest is translatable, with identity preserved", () => {
  const report = inspectVsCodeExtensionManifest({
    name: "harbor-night-theme",
    displayName: "Harbor Night Theme",
    publisher: "example",
    version: "1.2.0",
    license: "MIT",
    repository: { type: "git", url: "https://example.invalid/harbor-night.git" },
    engines: { vscode: "^1.90.0" },
    contributes: {
      themes: [{ label: "Harbor Night", uiTheme: "vs-dark", path: "./themes/harbor-night.json" }],
    },
  });
  assert.equal(report.error, undefined);
  assert.deepEqual(report.identity, {
    name: "harbor-night-theme",
    displayName: "Harbor Night Theme",
    publisher: "example",
    version: "1.2.0",
    license: "MIT",
    repository: "https://example.invalid/harbor-night.git",
    enginesVscode: "^1.90.0",
  });
  assert.deepEqual(
    report.pieces.map((piece) => [piece.kind, piece.status]),
    [["themes", "translatable"]],
  );
  assert.deepEqual(report.pieces[0]?.items, ["Harbor Night"]);
});

test("a code extension's executable parts are refused and declarations are metadata only", () => {
  const report = inspectVsCodeExtensionManifest({
    name: "power-tools",
    publisher: "example",
    version: "0.1.0",
    main: "./out/extension.js",
    activationEvents: ["onCommand:powerTools.run"],
    contributes: {
      commands: [{ command: "powerTools.run", title: "Run Power Tool" }],
      keybindings: [{ command: "powerTools.run", key: "ctrl+shift+p" }],
      snippets: [{ language: "typescript", path: "./snippets/ts.json" }],
      debuggers: [{ type: "power-debug", label: "Power Debug" }],
      quantumPanels: [{ id: "panel-1" }],
    },
  });
  const byKind = new Map(report.pieces.map((piece) => [piece.kind, piece]));
  assert.equal(byKind.get("main")?.status, "unsupported");
  assert.match(byKind.get("main")?.detail ?? "", /not run/);
  assert.equal(byKind.get("activationEvents")?.status, "unsupported");
  assert.equal(byKind.get("commands")?.status, "metadata-only");
  assert.deepEqual(byKind.get("commands")?.items, ["powerTools.run"]);
  assert.equal(byKind.get("keybindings")?.status, "translatable");
  assert.equal(byKind.get("snippets")?.status, "translatable");
  assert.equal(byKind.get("debuggers")?.status, "unsupported");
  assert.equal(byKind.get("quantumPanels")?.status, "unsupported");
  assert.equal(report.identity.license, undefined);
  const notManifest = inspectVsCodeExtensionManifest("nope");
  assert.match(notManifest.error ?? "", /not a JSON object/);
  assert.deepEqual(notManifest.pieces, []);
});

test("VS Code snippets become editor clips with converted tabstops and no execution", () => {
  const result = translateVsCodeSnippetsFile(
    JSON.stringify({
      "Log value": {
        prefix: ["log", "lg"],
        scope: "typescript,javascript",
        body: ["console.log('${1:label}:', $1, ${2:value});", "$0"],
        description: "Log a labeled value",
      },
      "Plain block": { prefix: "blk", body: "{\n\t$1\n}" },
    }),
    { fileLabel: "typescript.json", publisher: "Example Author", license: "MIT" },
  );
  assert.equal(result.error, undefined);
  assert.deepEqual(result.report.convertedNames, ["Log value", "Plain block"]);
  assert.deepEqual(result.report.provenance, {
    fileLabel: "typescript.json",
    publisher: "Example Author",
    license: "MIT",
  });
  const log = result.clips[0];
  assert.ok(log);
  assert.equal(log.scope, "editor");
  assert.equal(log.language, "typescript");
  assert.equal(log.trigger, "log");
  assert.equal(log.executeOnTerminalInsert, false);
  assert.equal(log.content, "console.log('${1:label}:', ${1:}, ${2:value});\n");
  assert.deepEqual(
    parseClipPlaceholders(log.content).map((entry) => entry.index),
    [1, 2],
  );
  assert.equal(
    renderClipWithValues(log.content, { label: "size", value: "42" }),
    "console.log('size:', , 42);\n",
  );
  assert.ok(result.report.notes.some((note) => note.includes("declares 2 prefixes")));
  assert.ok(result.report.notes.some((note) => note.includes("keeps only typescript")));
  assert.ok(result.report.notes.some((note) => note.includes("final tabstop")));
});

test("snippets using variables, transforms, choices or nesting are skipped and listed", () => {
  const result = translateVsCodeSnippetsFile(
    `{
      // JSONC is allowed, like theme files.
      "Uses variable": { "prefix": "uv", "body": "path: $TM_FILEPATH" },
      "Uses transform": { "prefix": "ut", "body": "\${1/(.*)/$1/}" },
      "Uses choice": { "prefix": "uc", "body": "\${1|red,blue|}" },
      "Uses nesting": { "prefix": "un", "body": "\${1:outer \${2:inner}}" },
      "Empty": { "prefix": "em", "body": [] },
      "Fine": { "prefix": "ok", "body": "plain $1 text" },
    }`,
    { language: "markdown" },
  );
  assert.equal(result.error, undefined);
  assert.deepEqual(result.report.convertedNames, ["Fine"]);
  assert.equal(result.clips[0]?.language, "markdown");
  const details = new Map(result.report.unsupported.map((piece) => [piece.kind, piece.detail]));
  assert.match(details.get("Uses variable") ?? "", /variable \$TM_FILEPATH/);
  assert.match(details.get("Uses transform") ?? "", /transform/);
  assert.match(details.get("Uses choice") ?? "", /choice/);
  assert.match(details.get("Uses nesting") ?? "", /nested/);
  assert.match(details.get("Empty") ?? "", /no usable body/);
  for (const piece of result.report.unsupported) assert.equal(piece.status, "unsupported");
  const tooBig = translateVsCodeSnippetsFile(`{"x":"${"y".repeat(300_000)}"}`);
  assert.match(tooBig.error ?? "", /larger than 256 KiB/);
  assert.deepEqual(tooBig.clips, []);
  const notSnippets = translateVsCodeSnippetsFile("[]");
  assert.match(notSnippets.error ?? "", /not a VS Code snippets object/);
});

test("keybindings for equivalent commands become valid Orvlet bindings; the rest are reported", () => {
  const result = translateVsCodeKeybindingsFile(
    `[
      // Everyday bindings.
      { "key": "ctrl+shift+p", "mac": "cmd+shift+p", "command": "workbench.action.showCommands" },
      { "key": "ctrl+b", "command": "workbench.action.toggleSidebarVisibility" },
      { "key": "ctrl+g", "command": "workbench.action.findInFiles" },
      { "key": "ctrl+j", "command": "workbench.action.terminal.toggleTerminal", "when": "terminalFocus" },
      { "key": "ctrl+k ctrl+s", "command": "workbench.action.openSettings" },
      { "key": "ctrl+shift+p", "command": "-workbench.action.showCommands" },
      { "key": "ctrl+alt+numpad0", "command": "workbench.action.zoomReset" },
      { "key": "ctrl+=", "command": "workbench.action.zoomIn", "args": { "amount": 1 } },
      { "key": "f5", "command": "workbench.action.openSettings2", "linux": "f6" },
    ]`,
    { fileLabel: "keybindings.json" },
  );
  assert.equal(result.error, undefined);
  assert.deepEqual(result.bindings, [
    {
      commandId: "openCommandCenter",
      binding: "CmdOrCtrl+Shift+p",
      fromCommand: "workbench.action.showCommands",
    },
    {
      commandId: "toggleSidebar",
      binding: "Ctrl+b",
      fromCommand: "workbench.action.toggleSidebarVisibility",
    },
    {
      commandId: "openSettings",
      binding: "F5",
      fromCommand: "workbench.action.openSettings2",
    },
  ]);
  for (const { commandId, binding } of result.bindings) {
    assert.ok(isValidShortcutBinding(binding), binding);
    assert.ok(
      SHORTCUT_COMMANDS.some((entry) => entry.id === commandId),
      commandId,
    );
  }
  assert.deepEqual(
    result.report.pieces.map((piece) => piece.status),
    [
      "translatable",
      "translatable",
      "metadata-only",
      "metadata-only",
      "unsupported",
      "unsupported",
      "unsupported",
      "unsupported",
      "translatable",
    ],
  );
  assert.match(result.report.pieces[3]?.detail ?? "", /terminalFocus/);
  assert.deepEqual(result.report.ignoredPlatformVariants, [
    "workbench.action.openSettings2: linux",
  ]);
  const notArray = translateVsCodeKeybindings({ key: "ctrl+b" });
  assert.match(notArray.error ?? "", /not a JSON array/);
});

test("a JetBrains plugin.xml is metadata only and its code is refused", () => {
  const report = inspectJetBrainsPluginXml(`<idea-plugin>
    <id>com.example.harbor</id>
    <name>Harbor Tools &amp; More</name>
    <version>2.1.0</version>
    <vendor email="dev@example.invalid">Example Author</vendor>
    <idea-version since-build="241"/>
    <depends>com.intellij.modules.platform</depends>
    <extensions defaultExtensionNs="com.intellij">
      <extension point="toolWindow"/>
    </extensions>
    <actions>
      <action id="Harbor.Run" class="com.example.Run"/>
      <action id="Harbor.Stop" class="com.example.Stop"/>
    </actions>
  </idea-plugin>`);
  assert.equal(report.error, undefined);
  assert.deepEqual(report.identity, {
    id: "com.example.harbor",
    name: "Harbor Tools & More",
    version: "2.1.0",
    vendor: "Example Author",
    sinceBuild: "241",
  });
  const byKind = new Map(report.pieces.map((piece) => [piece.kind, piece]));
  assert.equal(byKind.get("pluginCode")?.status, "unsupported");
  assert.match(byKind.get("pluginCode")?.detail ?? "", /does not run or convert/);
  assert.deepEqual(
    [byKind.get("depends")?.status, byKind.get("depends")?.count],
    ["metadata-only", 1],
  );
  assert.deepEqual(
    [byKind.get("actions")?.status, byKind.get("actions")?.count],
    ["metadata-only", 2],
  );
  assert.deepEqual(
    [byKind.get("extensions")?.status, byKind.get("extensions")?.count],
    ["metadata-only", 1],
  );
  const notPlugin = inspectJetBrainsPluginXml("<project><name>x</name></project>");
  assert.match(notPlugin.error ?? "", /not a JetBrains plugin descriptor/);
  assert.deepEqual(notPlugin.pieces, []);
});

test("a Nova extension manifest is metadata only and its code is refused", () => {
  const report = inspectNovaExtensionManifest({
    identifier: "com.example.harbor",
    name: "Harbor",
    organization: "Example Author",
    version: "1.0.0",
    license: "MIT",
    description: "Harbor tools for Nova.",
    main: "main.js",
    activationEvents: ["onLanguage:typescript"],
    entitlements: ["network", "process"],
    commands: [{ title: "Run Harbor", command: "harbor.run" }],
    secretTelepathy: true,
  });
  assert.equal(report.error, undefined);
  assert.deepEqual(report.identity, {
    id: "com.example.harbor",
    name: "Harbor",
    organization: "Example Author",
    version: "1.0.0",
    license: "MIT",
  });
  const byKind = new Map(report.pieces.map((piece) => [piece.kind, piece]));
  assert.equal(byKind.get("main")?.status, "unsupported");
  assert.match(byKind.get("main")?.detail ?? "", /not run/);
  assert.equal(byKind.get("activationEvents")?.status, "unsupported");
  assert.deepEqual(
    [byKind.get("commands")?.status, byKind.get("commands")?.items],
    ["metadata-only", ["harbor.run"]],
  );
  assert.deepEqual(
    [byKind.get("entitlements")?.status, byKind.get("entitlements")?.items],
    ["metadata-only", ["network", "process"]],
  );
  assert.equal(byKind.get("secretTelepathy")?.status, "unsupported");
  const notManifest = inspectNovaExtensionManifest(42);
  assert.match(notManifest.error ?? "", /not a JSON object/);
});

test("the starter catalog is exactly the bundled themes, clips, suggested sources and open registries", () => {
  const catalog = listBundledStarterCatalog();
  const themes = catalog.filter((entry) => entry.kind === "bundled-theme");
  const clips = catalog.filter((entry) => entry.kind === "bundled-clip");
  const sources = catalog.filter((entry) => entry.kind === "suggested-source");
  assert.equal(themes.length, Object.keys(BUILT_IN_THEME_DEFINITIONS).length);
  assert.equal(clips.length, DEFAULT_CONTEXTUAL_CLIPS.length);
  assert.equal(sources.length, SUGGESTED_PLUGIN_SOURCES.length);
  const registries = catalog.filter((entry) => entry.kind === "editor-registry");
  assert.deepEqual(registries, [...EDITOR_ADDON_REGISTRIES], "registries are exactly the static list");
  const curated = catalog.filter((entry) => entry.kind === "curated-listing");
  assert.equal(curated.length, CURATED_STARTER_LISTINGS.filter((listing) => isCuratedListingLicenseAllowed(listing.license)).length);
  assert.equal(catalog.length, themes.length + clips.length + sources.length + registries.length + curated.length);
  assert.deepEqual(
    clips.map((entry) => entry.name),
    DEFAULT_CONTEXTUAL_CLIPS.map((clip) => clip.title),
  );
  assert.deepEqual(
    sources.map((entry) => entry.license),
    SUGGESTED_PLUGIN_SOURCES.map((source) => source.license),
  );
  for (const entry of catalog) {
    assert.ok(entry.id && entry.name && entry.source && entry.license, JSON.stringify(entry));
    assert.ok(entry.permissions && entry.detail, entry.id);
  }
  for (const entry of [...themes, ...clips]) assert.equal(entry.status, "usable-now");
  for (const entry of sources) {
    assert.equal(entry.status, "metadata-only");
    assert.match(entry.permissions, /press Add/);
  }
});

// Small original fixtures written for these tests (not copied vendor sample assets).
const ICLS_DARK = `<scheme name="Pine Night" version="142" parent_scheme="Darcula">
  <colors>
    <option name="CARET_COLOR" value="c8e6c9" />
    <option name="SELECTION_BACKGROUND" value="24523a" />
    <option name="LINE_NUMBERS_COLOR" value="6b8570" />
    <option name="GUTTER_BACKGROUND" value="14201a" />
    <option name="INDENT_GUIDE" value="2a3d30" />
    <option name="CONSOLE_BACKGROUND_KEY" value="101a14" />
    <option name="HTML_TAG_TREE_LEVEL0" value="334455" />
  </colors>
  <attributes>
    <option name="TEXT">
      <value>
        <option name="FOREGROUND" value="dcead8" />
        <option name="BACKGROUND" value="16241b" />
      </value>
    </option>
    <option name="DEFAULT_COMMENT">
      <value>
        <option name="FOREGROUND" value="8aa88e" />
        <option name="FONT_TYPE" value="2" />
      </value>
    </option>
    <option name="DEFAULT_KEYWORD">
      <value>
        <option name="FOREGROUND" value="cf8e6d" />
        <option name="FONT_TYPE" value="1" />
      </value>
    </option>
    <option name="HYPERLINK_ATTRIBUTES">
      <value><option name="FOREGROUND" value="7ab8ff" /></value>
    </option>
    <option name="DIFF_INSERTED">
      <value><option name="BACKGROUND" value="1f3d24" /></value>
    </option>
    <option name="CONSOLE_RED_OUTPUT">
      <value><option name="FOREGROUND" value="e0685c" /></value>
    </option>
    <option name="CONSOLE_NORMAL_OUTPUT">
      <value><option name="FOREGROUND" value="dcead8" /></value>
    </option>
    <option name="WEIRD_SCOPE" baseAttributes="TEXT" />
  </attributes>
</scheme>`;

test("a dark JetBrains .icls scheme becomes a valid dark-only user theme", () => {
  const result = translateJetBrainsThemeFile(ICLS_DARK, { fileLabel: "pine-night.icls" });
  assert.equal(result.error, undefined);
  assert.ok(result.theme);
  assert.equal(result.theme.name, "Pine Night");
  assert.equal(result.theme.light, undefined);
  assert.equal(result.theme.dark?.background, "#16241b");
  assert.equal(result.theme.dark?.foreground, "#dcead8");
  assert.equal(result.theme.dark?.["foreground-subtle"], "#8aa88e");
  assert.equal(result.theme.dark?.["foreground-subtlest"], "#6b8570");
  assert.equal(result.theme.dark?.sidebar, "#14201a");
  assert.equal(result.theme.dark?.border, "#2a3d30");
  assert.equal(result.theme.dark?.selected, "#24523a");
  assert.equal(result.theme.dark?.brand, "#7ab8ff");
  assert.equal(result.theme.dark?.["diff-added"], "#1f3d24");
  assert.equal(result.theme.dark?.["terminal-bg"], "#101a14");
  assert.equal(result.theme.dark?.["terminal-red"], "#e0685c");
  assert.equal(result.theme.dark?.["terminal-cursor"], "#c8e6c9");
  assert.ok(validateUserColorTheme(result.theme).ok);
  assert.equal(result.report.format, "jetbrains-icls");
  assert.equal(result.report.appearance, "dark");
  assert.equal(result.report.provenance.sourceName, "Pine Night");
  assert.equal(result.report.provenance.license, undefined);
  assert.ok(result.report.ignoredColorKeys.includes("colors:HTML_TAG_TREE_LEVEL0"));
  const byKind = new Map(result.report.unsupported.map((piece) => [piece.kind, piece]));
  assert.equal(byKind.get("attributes")?.status, "unsupported");
  assert.deepEqual(byKind.get("attributes")?.items, ["DEFAULT_KEYWORD", "WEIRD_SCOPE"]);
  assert.equal(byKind.get("fontAndEffectTypes")?.count, 2);
  assert.match(byKind.get("inheritance")?.detail ?? "", /not resolved/);
});

test("JetBrains appearance comes from parent_scheme; DTD and unknown parents are refused", () => {
  const light = translateJetBrainsThemeFile(
    `<scheme name="Linen" version="142" parent_scheme="Default"><attributes><option name="TEXT"><value><option name="FOREGROUND" value="222222" /><option name="BACKGROUND" value="f7f3ea" /></value></option></attributes></scheme>`,
  );
  assert.ok(light.theme?.light);
  assert.equal(light.theme.dark, undefined);
  assert.equal(light.theme.light?.background, "#f7f3ea");
  const unknown = translateJetBrainsThemeFile(
    `<scheme name="Alien" version="142" parent_scheme="SomeCustomBase"><colors><option name="CARET_COLOR" value="112233" /></colors></scheme>`,
  );
  assert.equal(unknown.theme, undefined);
  assert.match(unknown.error ?? "", /will not guess/);
  const dtd = translateJetBrainsThemeFile(`<!DOCTYPE scheme [<!ENTITY copy "x">]>${ICLS_DARK}`);
  assert.equal(dtd.theme, undefined);
  assert.match(dtd.error ?? "", /DTD/);
  const notScheme = translateJetBrainsThemeFile("<html><body>nope</body></html>");
  assert.match(notScheme.error ?? "", /not a JetBrains color scheme/);
  const badColor = translateJetBrainsThemeFile(
    `<scheme name="Bad" version="142" parent_scheme="Darcula"><colors><option name="CARET_COLOR" value="expression(evil)" /><option name="GUTTER_BACKGROUND" value="101010" /></colors></scheme>`,
  );
  assert.ok(badColor.theme);
  assert.equal(badColor.theme.dark?.["terminal-cursor"], undefined);
  assert.deepEqual(badColor.report.invalidColors, [
    { key: "colors:CARET_COLOR", value: "expression(evil)" },
  ]);
});

const NOVA_DARK = `/* Original test fixture. */
meta {
  -theme-interface-style: dark;
  -theme-vibrancy: vibrant;
}
meta.window { background-color: #1c2733; border-color: #31404f; }
meta.titlebar { background-color: #18222d; color: #c9d6e2; }
meta.document { background-color: #202e3c; }
meta.text { color: #dce7f2; }
meta.text.selected { background-color: #33506e; }
meta.gutter { color: #7d93a8; }
meta.button.selected { background-color: #7ab8ff; color: #10202f; }
meta.textfield { background-color: #18222d; border-color: #31404f; }
meta.textfield.active { border-color: #7ab8ff; }
terminal.red { color: #e0685c; }
terminal.bright-red { color: #ff8a7a; }
keyword { color: #cf8e6d; font-weight: bold; }
identifier.function { color: #ffc66d; }
@media (prefers-color-scheme: dark) { meta.text { color: #000000; } }
`;

test("a dark Nova theme CSS file becomes a valid dark-only user theme", () => {
  const result = translateNovaThemeFile(NOVA_DARK, {
    fileLabel: "Harbor Dusk.css",
    license: "MIT",
  });
  assert.equal(result.error, undefined);
  assert.ok(result.theme);
  assert.equal(result.theme.name, "Harbor Dusk");
  assert.equal(result.theme.light, undefined);
  assert.equal(result.theme.dark?.background, "#202e3c");
  assert.equal(result.theme.dark?.foreground, "#dce7f2");
  assert.equal(result.theme.dark?.sidebar, "#1c2733");
  assert.equal(result.theme.dark?.header, "#18222d");
  assert.equal(result.theme.dark?.border, "#31404f");
  assert.equal(result.theme.dark?.primary, "#7ab8ff");
  assert.equal(result.theme.dark?.["primary-foreground"], "#10202f");
  assert.equal(result.theme.dark?.input, "#18222d");
  assert.equal(result.theme.dark?.["input-border-focused"], "#7ab8ff");
  assert.equal(result.theme.dark?.["terminal-bg"], "#202e3c");
  assert.equal(result.theme.dark?.["terminal-red"], "#e0685c");
  assert.equal(result.theme.dark?.["terminal-bright-red"], "#ff8a7a");
  assert.ok(validateUserColorTheme(result.theme).ok);
  assert.deepEqual(checkThemeContrast(result.theme.dark ?? {}, "dark"), []);
  assert.equal(result.report.format, "nova-css");
  assert.equal(result.report.provenance.license, "MIT");
  const byKind = new Map(result.report.unsupported.map((piece) => [piece.kind, piece]));
  // Syntax selectors fill the optional editor syntax tokens; font styles are reported.
  assert.equal(result.theme.dark?.["syntax-keyword"], "#cf8e6d");
  assert.equal(result.theme.dark?.["syntax-function"], "#ffc66d");
  assert.ok(result.report.mapped.some((entry) => entry.token === "syntax-keyword" && entry.from === "keyword:color"));
  assert.equal(byKind.get("syntaxSelectors"), undefined);
  assert.equal(byKind.get("syntaxStyles")?.count, 1);
  assert.equal(byKind.get("-theme-vibrancy")?.status, "unsupported");
  assert.deepEqual(byKind.get("atRules")?.items, ["@media"]);
  assert.equal(result.theme.dark?.foreground, "#dce7f2"); // the @media block was not interpreted
});

test("Nova defaults to light with a note and normalizes named colors, HSB and gradient fills", () => {
  const result = translateNovaThemeFile(
    `meta.document { background-color: #fbfaf7; }
meta.text { color: #232323; }
meta.window { background: linear-gradient(#ffffff, #eeeeee); border-color: rebeccapurple; }
meta.gutter { color: hsba(210, 20%, 40%, 1); }`,
    { fileLabel: "plain.css" },
  );
  assert.ok(result.theme?.light);
  assert.equal(result.theme.dark, undefined);
  assert.ok(result.report.notes.some((note) => note.includes("documented default")));
  assert.equal(result.theme.light?.sidebar, "#ffffff");
  assert.equal(result.theme.light?.border, "#663399");
  assert.equal(result.theme.light?.["foreground-subtlest"], "#525c66");
  assert.deepEqual(result.report.invalidColors, []);
  assert.ok(result.report.notes.some((note) => /gradient/i.test(note)));
  assert.equal(result.report.provenance.license, undefined);
  const unknownStyle = translateNovaThemeFile(
    `meta { -theme-interface-style: sepia; } meta.text { color: #111111; }`,
  );
  assert.equal(unknownStyle.theme, undefined);
  assert.match(unknownStyle.error ?? "", /unknown -theme-interface-style/);
  const empty = translateNovaThemeFile("/* nothing here */");
  assert.match(empty.error ?? "", /no Nova theme rules/);
});

test("TextMate colors fill editor syntax slots without changing UI roles", () => {
  const result = translateVsCodeThemeFile(
    JSON.stringify({
      name: "Scope Fill",
      type: "dark",
      colors: { "editor.background": "#101318" },
      tokenColors: [
        { settings: { foreground: "#d8dee9" } },
        { scope: "comment, punctuation.definition.comment", settings: { foreground: "#7a8699" } },
        { scope: ["invalid.illegal"], settings: { foreground: "#ff6b6b" } },
        { scope: ["markup.inserted.diff"], settings: { foreground: "#3ddc84" } },
        { scope: ["markup.deleted.diff"], settings: { foreground: "#e05252" } },
        { scope: ["keyword", "storage.type"], settings: { foreground: "#c792ea", fontStyle: "bold" } },
        { scope: ["string"], settings: { foreground: "#a5d6a7" } },
        { scope: ["comment.documentation"], settings: { foreground: "not-a-color" } },
      ],
    }),
  );
  assert.equal(result.error, undefined);
  assert.equal(result.theme?.dark?.foreground, "#d8dee9");
  assert.equal(result.theme?.dark?.["syntax-comment"], "#7a8699");
  assert.equal(result.theme?.dark?.["syntax-punctuation"], "#7a8699");
  assert.equal(result.theme?.dark?.["syntax-keyword"], "#c792ea");
  assert.equal(result.theme?.dark?.["syntax-string"], "#a5d6a7");
  assert.equal(result.theme?.dark?.destructive, undefined);
  assert.equal(result.theme?.dark?.success, undefined);
  const scopes = result.report.unsupported.find((piece) => piece.kind === "tokenColors")!;
  assert.deepEqual(scopes.items, ["comment.documentation", "invalid.illegal", "markup.deleted.diff", "markup.inserted.diff"]);
  assert.equal(scopes.count, 4);
  assert.ok(result.report.invalidColors.some(
    (entry) => entry.key === "tokenColors:comment.documentation" && entry.value === "not-a-color",
  ));
  assert.equal(
    result.report.unsupported.find((piece) => piece.kind === "tokenColorStyles")?.count,
    1,
  );
  assert.ok(validateUserColorTheme(result.theme!).ok);
});

test("a tokenColors-only theme imports its global and comment colors; a colorless theme is refused", () => {
  const only = translateVsCodeThemeFile(
    JSON.stringify({
      name: "Scopes Only",
      type: "light",
      tokenColors: [
        { settings: { foreground: "#24292e", background: "#ffffff" } },
        { scope: "comment", settings: { foreground: "#6a737d" } },
        { scope: "entity.name.type", settings: { foreground: "#d73a49" } },
      ],
    }),
  );
  assert.equal(only.error, undefined);
  assert.deepEqual(only.theme?.light, {
    background: "#ffffff",
    foreground: "#24292e",
    "syntax-comment": "#6a737d",
    "syntax-type": "#d73a49",
  });
  assert.deepEqual(only.report.unsupported, []);
  const nothing = translateVsCodeThemeFile(JSON.stringify({ name: "Empty", type: "dark" }));
  assert.equal(nothing.theme, undefined);
  assert.match(nothing.error ?? "", /no workbench colors or token colors/);
});

const JETBRAINS_UI_DARK = {
  name: "Harbor UI Dark",
  dark: true,
  author: "Example Author",
  editorScheme: "/themes/HarborScheme.xml",
  colors: { Blue: "#6ea8ff", PanelBg: "#141a24" },
  icons: { "/actions/run.svg": "/icons/run.svg" },
  ui: {
    "*": { background: "#10151e" },
    "Panel.background": "PanelBg",
    Panel: { foreground: "#d7e0ee" },
    Label: { foreground: "#d7e0ee", infoForeground: "#93a5c0", disabledForeground: "#5d7396" },
    ToolWindow: { background: "#0f141f" },
    "MainToolbar.background": "#131a28",
    Borders: { color: "#26334d" },
    Component: { focusedBorderColor: "Blue", focusColor: "Blue", arc: 4 },
    TextField: { background: "#0b1019" },
    Button: { default: { startBackground: "Blue", foreground: "#0a1424" }, background: "#1a2436" },
    Link: { activeForeground: "#82baff" },
    List: { selectionBackground: "#1d3252" },
    Popup: { background: "#162032" },
    "Menu.background": "#162032",
    "ScrollBar.thumb": "#2a3c5c",
  },
};

test("a JetBrains .theme.json becomes a valid single-appearance theme; the rest is reported", () => {
  const result = translateJetBrainsUiThemeFile(JSON.stringify(JETBRAINS_UI_DARK), {
    fileLabel: "harbor.theme.json",
  });
  assert.equal(result.error, undefined);
  assert.equal(result.theme?.name, "Harbor UI Dark");
  assert.equal(result.theme?.light, undefined);
  assert.equal(result.theme?.dark?.background, "#141a24"); // palette reference resolved in-file
  assert.equal(result.theme?.dark?.foreground, "#d7e0ee");
  assert.equal(result.theme?.dark?.["foreground-subtle"], "#93a5c0");
  assert.equal(result.theme?.dark?.["foreground-subtlest"], "#5d7396");
  assert.equal(result.theme?.dark?.sidebar, "#0f141f");
  assert.equal(result.theme?.dark?.header, "#131a28");
  assert.equal(result.theme?.dark?.border, "#26334d");
  assert.equal(result.theme?.dark?.input, "#0b1019");
  assert.equal(result.theme?.dark?.primary, "#6ea8ff"); // nested Button.default + palette
  assert.equal(result.theme?.dark?.["primary-foreground"], "#0a1424");
  assert.equal(result.theme?.dark?.brand, "#82baff");
  assert.equal(result.theme?.dark?.selected, "#1d3252");
  assert.equal(result.theme?.dark?.menu, "#162032");
  // Editor/terminal colors belong to the .icls scheme and are never fabricated from UI colors.
  assert.equal(result.theme?.dark?.["terminal-bg"], undefined);
  assert.ok(validateUserColorTheme(result.theme!).ok);
  assert.equal(result.report.format, "jetbrains-theme-json");
  assert.equal(result.report.appearance, "dark");
  assert.equal(result.report.provenance.publisher, "Example Author"); // the file's author, as stated
  assert.equal(result.report.provenance.license, undefined);
  assert.ok(result.report.ignoredColorKeys.includes("ScrollBar.thumb"));
  const byKind = new Map(result.report.unsupported.map((piece) => [piece.kind, piece]));
  assert.equal(byKind.get("icons")?.count, 1);
  assert.match(byKind.get("editorScheme")?.detail ?? "", /import that \.icls file separately/);
  assert.deepEqual(byKind.get("nonColorUi")?.items, ["Component.arc"]);
});

test("JetBrains .theme.json refuses a missing appearance and reports invalid colors", () => {
  const refused = translateJetBrainsUiThemeFile(
    JSON.stringify({ name: "Mystery", ui: { "Panel.background": "#000000" } }),
  );
  assert.equal(refused.theme, undefined);
  assert.match(refused.error ?? "", /does not declare its appearance/);
  const light = translateJetBrainsUiThemeFile(
    JSON.stringify({
      name: "Paper UI",
      dark: false,
      ui: {
        "Panel.background": "#faf8f3",
        Label: { foreground: "url(https://example.invalid/x)" },
        "ToolWindow.background": "#f0ece2",
      },
    }),
  );
  assert.ok(light.theme?.light);
  assert.equal(light.theme?.dark, undefined);
  assert.equal(light.theme?.light?.background, "#faf8f3");
  assert.equal(light.theme?.light?.foreground, undefined);
  assert.deepEqual(light.report.invalidColors, [
    { key: "Label.foreground", value: "url(https://example.invalid/x)" },
  ]);
  const noUi = translateJetBrainsUiThemeFile(JSON.stringify({ name: "Bare", dark: true }));
  assert.match(noUi.error ?? "", /no UI colors/);
});

test("manifest metadata kinds name their exact reason and list what was declared", () => {
  const report = inspectVsCodeExtensionManifest({
    name: "everything-bag",
    publisher: "example",
    version: "1.0.0",
    contributes: {
      commands: [{ command: "bag.open", title: "Open Bag" }],
      menus: { "editor/context": [{ command: "bag.open" }], commandPalette: [] },
      languages: [{ id: "baglang", extensions: [".bag"] }],
      grammars: [{ language: "baglang", scopeName: "source.bag", path: "./bag.tmLanguage.json" }],
      iconThemes: [{ id: "bag-icons", label: "Bag Icons", path: "./icons.json" }],
      configuration: {
        title: "Bag",
        properties: {
          "bag.width": { type: "number", default: 42 },
          "bag.mode": { type: "string", default: "roomy" },
          "bag.secret": { type: "string" },
        },
      },
    },
  });
  const byKind = new Map(report.pieces.map((piece) => [piece.kind, piece]));
  assert.equal(byKind.get("commands")?.status, "metadata-only");
  assert.deepEqual(byKind.get("commands")?.items, ["bag.open"]);
  assert.match(byKind.get("commands")?.detail ?? "", /handlers are extension code/);
  assert.deepEqual([byKind.get("menus")?.count, byKind.get("menus")?.items], [
    2,
    ["commandPalette", "editor/context"],
  ]);
  assert.deepEqual(byKind.get("languages")?.items, ["baglang"]);
  // Languages, grammars and icon themes now have Orvlet owners (installed from Open VSX).
  assert.equal(byKind.get("languages")?.status, "translatable");
  assert.match(byKind.get("languages")?.detail ?? "", /Open VSX/);
  assert.deepEqual(byKind.get("grammars")?.items, ["source.bag"]);
  assert.equal(byKind.get("grammars")?.status, "translatable");
  assert.match(byKind.get("grammars")?.detail ?? "", /injection grammars are reported/);
  assert.equal(byKind.get("iconThemes")?.status, "translatable");
  assert.deepEqual(byKind.get("iconThemes")?.items, ["Bag Icons"]);
  assert.match(byKind.get("iconThemes")?.detail ?? "", /font-glyph icons are reported/);
  const configuration = byKind.get("configuration")!;
  assert.equal(configuration.status, "metadata-only");
  assert.equal(configuration.count, 3);
  assert.deepEqual(configuration.suggestions, [
    { key: "bag.width", defaultValue: "42" },
    { key: "bag.mode", defaultValue: '"roomy"' },
  ]);
  assert.match(configuration.detail, /never written to Orvlet settings/);
  assert.match(configuration.detail, /bag\.width = 42/);
});

test("configuration arrays yield suggestions too; a JetBrains themeProvider is translatable", () => {
  const report = inspectVsCodeExtensionManifest({
    name: "array-config",
    contributes: {
      configuration: [
        { title: "One", properties: { "a.x": { default: true } } },
        { title: "Two", properties: { "b.y": { default: [1, 2] } } },
      ],
    },
  });
  const configuration = report.pieces.find((piece) => piece.kind === "configuration")!;
  assert.deepEqual(configuration.suggestions, [
    { key: "a.x", defaultValue: "true" },
    { key: "b.y", defaultValue: "[1,2]" },
  ]);
  const jetbrains = inspectJetBrainsPluginXml(`<idea-plugin>
    <id>com.example.themes</id><name>Example Themes</name>
    <extensions defaultExtensionNs="com.intellij">
      <themeProvider id="harbor" path="/themes/harbor.theme.json"/>
    </extensions>
  </idea-plugin>`);
  const themes = jetbrains.pieces.find((piece) => piece.kind === "themes")!;
  assert.equal(themes.status, "translatable");
  assert.match(themes.detail, /\.theme\.json/);
});
