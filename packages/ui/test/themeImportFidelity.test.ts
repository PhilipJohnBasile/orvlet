import assert from "node:assert/strict";
import test from "node:test";
import { translateNovaThemeFile, translateVsCodeThemeFile } from "@orvlet/shared/cross-editor-translation";

test("Nova safely keeps the metadata rule after imports and normalizes reordered selectors and wide-gamut colors", () => {
  const result = translateNovaThemeFile(`
    @import url("https://example.invalid/ignored{;}.css");
    meta { -theme-interface-style: dark; -theme-display-name: "Field notes; Night"; }
    window.meta { background-color: color(display-p3 0.5 0.5 0.5 / 50%); }
    text.meta { color: White; }
    meta.document { background: Black; }
    meta.titlebar { background-color: linear-gradient(to bottom, color(display-p3 1 0 0) 0%, white 100%); }
    selected.button.meta { background: linear-gradient(90deg, black, white); background-color: rebeccapurple; color: transparent; }
    meta.button { background: navy; background: linear-gradient(white, black); }
    function.identifier { color: hsba(120, 100%, 100%, 0.5); }
    string { color: hsl(0.5turn 100% 50%); }
    keyword { color: var(--remote); }
    comment { color: expression(alert(1)); }
    meta.textfield { background: linear-gradient(white, url(https://example.invalid/a)); }
  `, { fileLabel: "fallback.css" });
  assert.equal(result.error, undefined);
  assert.equal(result.theme?.name, "Field notes; Night");
  const dark = result.theme?.dark;
  assert.equal(dark?.foreground, "#ffffff");
  assert.equal(dark?.background, "#000000");
  assert.equal(dark?.sidebar, "#80808080");
  assert.equal(dark?.header, "#ff0000");
  assert.equal(dark?.primary, "#663399");
  assert.equal(dark?.secondary, "#000080");
  assert.equal(dark?.["primary-foreground"], "#00000000");
  assert.equal(dark?.["syntax-function"], "#00ff0080");
  assert.equal(dark?.["syntax-string"], "#00ffff");
  assert.equal(dark?.["syntax-keyword"], undefined);
  assert.equal(dark?.input, undefined);
  assert.equal(result.report.appearance, "dark");
  assert.deepEqual(result.report.unsupported.find(({ kind }) => kind === "atRules")?.items, ["@import"]);
  assert.ok(result.report.notes.some((note) => /Display P3.*sRGB.*clipped/u.test(note)));
  assert.equal(result.report.notes.filter((note) => /Gradient reduced/u.test(note)).length, 1);
  assert.ok(result.report.mapped.some(({ token, from }) => token === "foreground" && from === "text.meta:color"));
  assert.deepEqual(result.report.invalidColors.map(({ key }) => key).sort(), [
    "comment:color", "keyword:color", "meta.textfield:background",
  ]);
});

test("Nova imports a syntax-only theme and keeps diagnostics for unusable CSS", () => {
  const result = translateNovaThemeFile("comment { color: lightgrey; } value.number { color: #123; }", {
    fileLabel: "Field notes.css",
  });
  assert.deepEqual(result.theme, { name: "Field notes", light: { "syntax-value": "#123", "syntax-comment": "#d3d3d3" } });
  const invalid = translateNovaThemeFile('/* Import only */ @import "one.css";');
  assert.equal(invalid.theme, undefined);
  assert.deepEqual(invalid.report.unsupported[0]?.items, ["@import"]);
});

const json = (value: unknown) => JSON.stringify(value);

test("VS Code resolves the include chain relative to each package file and merges base colors and syntax", () => {
  const result = translateVsCodeThemeFile(json({
    name: "Entry", include: "../mid.json", colors: { "editor.background": "#202020" },
    tokenColors: [{ scope: "keyword.control", settings: { foreground: "#b680d9" } }],
  }), {
    entryPath: "themes/entry.json",
    uiTheme: "vs-dark",
    packageFiles: new Map([
      ["mid.json", json({ include: "./base/theme.json", colors: { "sideBar.background": "#181822" } })],
      ["base/theme.json", json({
        name: "Inherited", type: "light",
        colors: { "editor.background": "#fff", "editor.foreground": "#fafafa" },
        tokenColors: [
          { scope: "keyword", settings: { foreground: "#5050dd" } },
          { scope: "support.type", settings: { foreground: "#99dfb3" } },
        ],
        semanticTokenColors: { function: "#6bb4dd" },
      })],
    ]),
  });
  assert.deepEqual(result.theme, {
    name: "Entry", dark: {
      background: "#202020", foreground: "#fafafa", sidebar: "#181822", panel: "#181822",
      "background-alt": "#181822", "terminal-fg": "#fafafa",
      "syntax-keyword": "#b680d9", "syntax-type": "#99dfb3", "syntax-function": "#6bb4dd",
    },
  });
  assert.equal(result.report.notes.filter((note) => note.startsWith("Inherited colors")).length, 2);
});

test("VS Code refuses escaped paths and terminates aliases, cycles and deeply nested chains", () => {
  for (const include of ["../../outside.json", "/abs.json", "https://example.invalid/f.json", "%2e%2e/outside.json", "C:\\bad.json", "..\\bad.json"]) {
    const result = translateVsCodeThemeFile(json({ include, type: "dark" }), {
      entryPath: "themes/entry.json",
      loadPackageFile: () => assert.fail("An unsafe path reached the loader"),
    });
    assert.equal(result.theme, undefined);
    assert.match(result.report.unsupported[0]?.detail ?? "", /inside the theme package/u);
  }
  const loads: string[] = [];
  const entry = json({ include: "./base.json", type: "dark", colors: { "editor.background": "#141414" } });
  const cycle = translateVsCodeThemeFile(entry, {
    entryPath: "themes/entry.json",
    loadPackageFile: (path) => {
      loads.push(path);
      return json({ include: "../themes/./entry.json" });
    },
  });
  assert.equal(cycle.theme?.dark?.background, "#141414");
  assert.deepEqual(loads, ["themes/base.json"]);
  assert.match(cycle.report.unsupported[0]?.detail ?? "", /cycle/u);

  loads.length = 0;
  const deep = translateVsCodeThemeFile(json({ include: "0.json", type: "dark" }), {
    entryPath: "root.json",
    loadPackageFile: (path) => {
      loads.push(path);
      return json({ include: `${Number.parseInt(path, 10) + 1}.json` });
    },
  });
  assert.equal(loads.length, 8);
  assert.match(deep.report.unsupported[0]?.detail ?? "", /eight/u);
});

test("VS Code keeps workbench roles, all ANSI colors, semantic priority and input-border diagnostics", () => {
  const names = ["Black", "Red", "Green", "Yellow", "Blue", "Magenta", "Cyan", "White"];
  const ansi = [...names, ...names.map((name) => `Bright${name}`)];
  const result = translateVsCodeThemeFile(json({
    uiTheme: "vs",
    colors: {
      "input.background": "#888888", "editor.background": "#888888",
      "editorError.foreground": "#c63333", "editorWarning.foreground": "#ab6211",
      "terminal.inactiveSelectionBackground": "#667788", "editor.inactiveSelectionBackground": "#123456",
      ...Object.fromEntries(ansi.map((name, index) => [`terminal.ansi${name}`, `#0000${index.toString(16).padStart(2, "0")}`])),
    },
    tokenColors: [{
      scope: "string, constant.numeric, entity.name.function, variable.parameter, entity.name.tag, entity.other.attribute-name, punctuation, meta",
      settings: { foreground: "#123456" },
    }, { scope: ["invalid", "comment"], settings: { foreground: "#234567" } }],
    semanticTokenColors: {
      "function:javascript": "#204040", function: { foreground: "#103030", bold: true },
      "variable.readonly": "#f852df", number: "#465789",
    },
  }));
  const light = result.theme?.light;
  assert.equal(light?.destructive, "#c63333");
  assert.equal(light?.warning, "#ab6211");
  assert.equal(light?.["syntax-comment"], "#234567");
  assert.equal(light?.["syntax-function"], "#103030");
  assert.equal(light?.["syntax-parameter"], "#f852df");
  assert.equal(light?.["syntax-value"], "#465789");
  for (const slot of ["tag", "property", "string", "punctuation", "meta"]) {
    assert.equal(light?.[`syntax-${slot}` as keyof typeof light], "#123456");
  }
  assert.equal(light?.["terminal-selection-inactive"], "#667788");
  for (const [index, name] of ansi.entries()) {
    const key = `terminal-${name.replace("Bright", "bright-").toLowerCase()}` as keyof typeof light;
    assert.equal(light?.[key], `#0000${index.toString(16).padStart(2, "0")}`);
  }
  assert.ok(result.report.notes.some((note) => /Missing input-border.*needs 3.0:1/u.test(note)));
  assert.deepEqual(result.report.unsupported.find(({ kind }) => kind === "tokenColors")?.items, ["invalid"]);
});
