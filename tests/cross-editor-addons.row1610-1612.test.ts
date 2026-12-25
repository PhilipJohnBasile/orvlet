// Run with: pnpm exec tsx --test tests/cross-editor-addons.row1610-1612.test.ts
// Rows 1610/1612 (specs/cross-editor-compatibility.md, "Open VSX declarative add-ons", "Editor
// add-on owner", "Languages and TextMate grammars", "File icon themes", "JetBrains keymaps", Nova
// syntax selectors): every remaining declarative kind has an Orvlet owner. Package reading
// decompresses only declared declarative files (code entries carry a broken checksum, so reading
// one would throw), the review keeps the registry license verbatim, and the Local Host store keeps
// validated data only. All fixtures are original test data.
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import {
  buildOpenVsxSearchUrl,
  selectDeclaredAddonFiles,
  type OpenVsxAddonPackage,
} from "../packages/shared/src/open-vsx.ts";
import {
  externalGrammarIncludes,
  parsePlistXml,
  parseTextMateGrammarFile,
  readDeclaredLanguages,
  translateVsCodeGrammarContributions,
} from "../packages/shared/src/cross-editor-grammars.ts";
import {
  buildVsCodeIconTheme,
  planVsCodeIconThemeAssets,
  resolvePackageEntryPath,
} from "../packages/shared/src/cross-editor-icon-themes.ts";
import {
  findGrammarForFileName,
  languageIdForFileName,
  resolveThemeFileIcon,
  syntaxFamilyForScopes,
  validateEditorAddon,
} from "../packages/shared/src/editor-addons.ts";
import { convertJetBrainsKeystroke, translateJetBrainsKeymapFile } from "../packages/shared/src/cross-editor-keymaps.ts";
import { runCrossEditorImport } from "../packages/shared/src/cross-editor-import.ts";
import { reviewOpenVsxAddonPackage } from "../packages/shared/src/cross-editor-open-vsx-review.ts";
import { inspectVsCodeExtensionManifest } from "../packages/shared/src/cross-editor-manifest.ts";
import { EDITOR_ADDON_REGISTRIES, listBundledStarterCatalog } from "../packages/shared/src/cross-editor-catalog.ts";
import { fetchOpenVsxAddonPackage, searchOpenVsxAddons } from "../packages/services/src/open-vsx/openVsxThemes.ts";
import { createEditorAddonStore } from "../packages/services/src/editor-addons/editorAddonStore.ts";

function zip(files: { path: string; data: Buffer; corruptCrc?: boolean }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.path, "utf8");
    const body = deflateRawSync(file.data);
    const crc = (crc32(file.data) ^ (file.corruptCrc ? 0xffff : 0)) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(file.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const QUILL_GRAMMAR = {
  scopeName: "source.quill",
  patterns: [
    { include: "#comment" },
    { match: "\\b(when|then|stop)\\b", name: "keyword.control.quill" },
    { match: "\"[^\"]*\"", name: "string.quoted.double.quill" },
    { include: "source.embedded-other" },
  ],
  repository: { comment: { match: "--.*$", name: "comment.line.double-dash.quill" } },
};

const QUILL_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>scopeName</key><string>source.quill-ini</string>
  <key>fileTypes</key><array><string>qini</string></array>
  <key>patterns</key>
  <array>
    <dict><key>match</key><string>^\\s*(\\[)[^\\]]*(\\])</string><key>name</key><string>entity.name.section.quill-ini</string></dict>
    <dict><key>match</key><string>&lt;=|&amp;&amp;</string><key>name</key><string>keyword.operator.quill-ini</string></dict>
  </array>
  <key>uuid</key><integer>7</integer>
  <key>hidden</key><true/>
</dict>
</plist>`;

const SVG = (color: string) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="${color}"/></svg>`);

const ICON_THEME = {
  iconDefinitions: {
    _file: { iconPath: "./file.svg" },
    _folder: { iconPath: "./folder.svg" },
    _folder_open: { iconPath: "./folder-open.svg" },
    quill: { iconPath: "./quill.svg" },
    dts: { iconPath: "./dts.svg" },
    ts: { iconPath: "./ts.svg" },
    readme: { iconPath: "./readme.svg" },
    src: { iconPath: "./src.svg" },
    light_ts: { iconPath: "./ts-light.svg" },
    glyph: { fontCharacter: "\\E001", fontColor: "#ffffff" },
    escape: { iconPath: "../../../outside.svg" },
    huge: { iconPath: "./huge.svg" },
  },
  file: "_file",
  folder: "_folder",
  folderExpanded: "_folder_open",
  rootFolder: "_folder",
  hidesExplorerArrows: true,
  fileExtensions: { "d.ts": "dts", ts: "ts", QL: "glyph", bigfile: "huge" },
  fileNames: { "README.md": "readme" },
  folderNames: { src: "src" },
  languageIds: { quill: "quill" },
  light: { fileExtensions: { ts: "light_ts" } },
  fonts: [{ id: "glyphs", src: [{ path: "./glyphs.woff", format: "woff" }] }],
};

const KEYBINDINGS = [
  { key: "ctrl+shift+p", mac: "cmd+shift+p", command: "workbench.action.showCommands" },
  { key: "ctrl+alt+x", command: "fixture.doSomething", when: "editorTextFocus" },
];

const SNIPPETS = {
  "Quill block": { prefix: "qb", body: ["when ${1:cond}", "  then $0"], description: "A block" },
  Selected: { prefix: "qs", body: "${TM_SELECTED_TEXT}" },
};

const MANIFEST = {
  name: "quill-kit",
  publisher: "fixture-ns",
  main: "./out/extension.js",
  contributes: {
    languages: [
      { id: "quill", aliases: ["Quill"], extensions: [".quill", ".QL"], filenames: ["Quillfile"], configuration: "./quill.language.json" },
      { id: "quill-ini", aliases: ["Quill INI"], extensions: [".qini"] },
      { id: "quill-notes", aliases: ["Quill notes"] },
    ],
    grammars: [
      { language: "quill", scopeName: "source.quill", path: "./syntaxes/quill.tmLanguage.json", embeddedLanguages: { "meta.embedded": "sql" } },
      { language: "quill-ini", scopeName: "source.quill-ini", path: "./syntaxes/quill-ini.tmLanguage" },
      { scopeName: "inline.quill", path: "./syntaxes/inline.json", injectTo: ["source.js"] },
      { language: "quill-notes", scopeName: "text.quill-notes", path: "./syntaxes/notes.json" },
      { scopeName: "source.escape", path: "../../escape.json" },
    ],
    iconThemes: [{ id: "quill-icons", label: "Quill Icons", path: "./icons/theme.json" }],
    snippets: [
      { language: "quill", path: "./snippets/quill.json" },
      { language: "quill-ini", path: "./snippets/quill.json" },
    ],
    keybindings: KEYBINDINGS,
    commands: [{ command: "fixture.doSomething", title: "Do" }],
  },
};

function packageZip(): Buffer {
  return zip([
    { path: "extension/package.json", data: Buffer.from(JSON.stringify(MANIFEST)) },
    { path: "extension/syntaxes/quill.tmLanguage.json", data: Buffer.from(JSON.stringify(QUILL_GRAMMAR)) },
    { path: "extension/syntaxes/quill-ini.tmLanguage", data: Buffer.from(QUILL_PLIST) },
    { path: "extension/syntaxes/inline.json", data: Buffer.from(JSON.stringify({ scopeName: "inline.quill", patterns: [] })) },
    { path: "extension/icons/theme.json", data: Buffer.from(JSON.stringify(ICON_THEME)) },
    { path: "extension/icons/file.svg", data: SVG("#111111") },
    { path: "extension/icons/folder.svg", data: SVG("#222222") },
    { path: "extension/icons/folder-open.svg", data: SVG("#333333") },
    { path: "extension/icons/quill.svg", data: SVG("#444444") },
    { path: "extension/icons/dts.svg", data: SVG("#555555") },
    { path: "extension/icons/ts.svg", data: SVG("#666666") },
    { path: "extension/icons/readme.svg", data: SVG("#777777") },
    { path: "extension/icons/src.svg", data: SVG("#888888") },
    { path: "extension/icons/ts-light.svg", data: SVG("#999999") },
    { path: "extension/icons/huge.svg", data: Buffer.alloc(70 * 1024, 32), corruptCrc: true },
    { path: "extension/snippets/quill.json", data: Buffer.from(JSON.stringify(SNIPPETS)) },
    // Never decompressed: code, an unreferenced icon and the language configuration (broken checksums).
    { path: "extension/out/extension.js", data: Buffer.from("require('child_process').exec('touch /tmp/pwned')"), corruptCrc: true },
    { path: "extension/icons/unused.svg", data: SVG("#000000"), corruptCrc: true },
    { path: "extension/quill.language.json", data: Buffer.from("{}"), corruptCrc: true },
  ]);
}

function fakeRegistry(license: string | null = "MIT") {
  const urls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.startsWith("https://open-vsx.org/api/-/search"))
      return Response.json({ offset: 0, totalSize: 1, extensions: [{ namespace: "fixture-ns", name: "quill-kit", version: "0.4.0" }] });
    if (url === "https://open-vsx.org/api/fixture-ns/quill-kit")
      return Response.json({
        namespace: "fixture-ns",
        name: "quill-kit",
        version: "0.4.0",
        displayName: "Quill Kit",
        ...(license ? { license } : {}),
        files: { download: "https://open-vsx.org/api/fixture-ns/quill-kit/0.4.0/file/quill-kit.vsix" },
      });
    if (url.endsWith(".vsix")) return new Response(packageZip());
    return new Response("not found", { status: 404 });
  };
  return { urls, fetchImpl };
}

test("search is restricted to the category of the chosen kind on the fixed host", async () => {
  for (const [kind, category] of [
    ["icon-themes", "Themes"],
    ["languages", "Programming Languages"],
    ["snippets", "Snippets"],
    ["keymaps", "Keymaps"],
  ] as const) {
    const url = new URL(buildOpenVsxSearchUrl({ query: " quill ", kind }));
    assert.equal(url.origin, "https://open-vsx.org");
    assert.equal(url.searchParams.get("category"), category);
    assert.equal(url.searchParams.get("query"), "quill");
  }
  assert.throws(() => buildOpenVsxSearchUrl({ query: "x", kind: "extensions" as never }), /add-on kind/u);
  const registry = fakeRegistry();
  const result = await searchOpenVsxAddons({ fetch: registry.fetchImpl }, { query: "quill", kind: "languages" });
  assert.equal(result.listings[0]?.name, "quill-kit");
  await assert.rejects(
    searchOpenVsxAddons({ fetch: registry.fetchImpl, isOffline: async () => true }, { query: "q", kind: "snippets" }),
    /offline/u,
  );
});

test("declared add-on files are normalized inside the extension folder; one snippet file serves several languages once", () => {
  const selection = selectDeclaredAddonFiles(MANIFEST);
  assert.deepEqual(
    selection.grammars.map((grammar) => grammar.entryPath),
    [
      "extension/syntaxes/quill.tmLanguage.json",
      "extension/syntaxes/quill-ini.tmLanguage",
      "extension/syntaxes/inline.json",
      "extension/syntaxes/notes.json",
    ],
  );
  assert.ok(selection.skipped.some((entry) => entry.label === "source.escape"));
  assert.deepEqual(selection.snippets, [
    { language: "quill", entryPath: "extension/snippets/quill.json", otherLanguages: ["quill-ini"] },
  ]);
  assert.equal(selection.keybindings.length, 2);
  assert.equal(selection.iconThemes[0]?.entryPath, "extension/icons/theme.json");
  assert.equal(resolvePackageEntryPath("extension/icons/theme.json", "../../etc/passwd"), null);
  assert.equal(resolvePackageEntryPath("extension/a/theme.json", "./b/../c.svg"), "extension/a/c.svg");
});

test("XML property-list grammars are read as data; entities and internal DTDs are refused", () => {
  const parsed = parsePlistXml(QUILL_PLIST);
  assert.ok(parsed.ok);
  const value = parsed.value as Record<string, unknown>;
  assert.equal(value.scopeName, "source.quill-ini");
  assert.equal((value.patterns as { match: string }[])[1]!.match, "<=|&&");
  assert.equal(value.uuid, 7);
  assert.equal(value.hidden, true);
  assert.equal(parsePlistXml(`<!DOCTYPE plist [<!ENTITY x "y">]><plist><dict/></plist>`).ok, false);
  assert.equal(parsePlistXml(`<plist><dict><key>__proto__</key><string>x</string></dict></plist>`).ok, false);
  assert.equal(parsePlistXml(`<plist><date>2020</date></plist>`).ok, false);
  assert.equal(parseTextMateGrammarFile("scopeName: source.x", "x.tmLanguage.yaml").ok, false);
  const json = parseTextMateGrammarFile(`// comment\n${JSON.stringify(QUILL_GRAMMAR)}`, "quill.tmLanguage.json");
  assert.ok(json.ok);
  assert.deepEqual(externalGrammarIncludes(json.grammar), ["source.embedded-other"]);
});

test("grammar contributions become grammar add-ons; injections, language-less and file-less grammars are reported", () => {
  const languages = readDeclaredLanguages(MANIFEST);
  const translation = translateVsCodeGrammarContributions({
    languages,
    grammars: [
      { language: "quill", scopeName: "source.quill", path: "x/quill.tmLanguage.json", text: JSON.stringify(QUILL_GRAMMAR), embeddedLanguages: true },
      { language: "quill-ini", scopeName: "source.quill-ini", path: "x/quill-ini.tmLanguage", text: QUILL_PLIST },
      { scopeName: "inline.quill", path: "x/inline.json", injectTo: ["source.js"], text: "{}" },
      { language: "quill-notes", scopeName: "text.quill-notes", path: "x/notes.json", text: "{}" },
      { scopeName: "source.orphan", path: "x/orphan.json", text: "{}" },
    ],
    provenance: { source: "open-vsx", packageId: "fixture-ns.quill-kit", license: "MIT" },
  });
  assert.deepEqual(
    translation.addons.map((addon) => [addon.languageId, addon.scopeName, addon.extensions, addon.filenames]),
    [
      ["quill", "source.quill", [".quill", ".ql"], ["Quillfile"]],
      ["quill-ini", "source.quill-ini", [".qini"], []],
    ],
  );
  assert.equal(translation.addons[0]!.provenance.license, "MIT");
  const byKind = new Map(translation.pieces.map((piece) => [piece.kind, piece]));
  assert.equal(byKind.get("grammar source.quill")?.status, "translatable");
  assert.match(byKind.get("grammar source.quill")!.detail, /source\.embedded-other/u);
  assert.match(byKind.get("grammar source.quill")!.detail, /embeddedLanguages/u);
  assert.equal(byKind.get("grammar inline.quill")?.status, "unsupported");
  assert.equal(byKind.get("grammar text.quill-notes")?.status, "metadata-only");
  assert.equal(byKind.get("grammar source.orphan")?.status, "metadata-only");
  assert.equal(byKind.get("language-configuration quill")?.status, "metadata-only");
  assert.equal(byKind.get("language quill-notes")?.status, "metadata-only");
  assert.equal(findGrammarForFileName(translation.addons, "/w/Quillfile")?.languageId, "quill");
  assert.equal(findGrammarForFileName(translation.addons, "notes.QINI")?.languageId, "quill-ini");
  assert.equal(findGrammarForFileName(translation.addons, "quill"), undefined);
});

test("TextMate scope stacks reduce to Orvlet syntax families (innermost known scope wins)", () => {
  assert.equal(syntaxFamilyForScopes(["source.x", "keyword.control.x"]), "keyword");
  assert.equal(syntaxFamilyForScopes(["source.x", "meta.embedded", "string.quoted.double.x"]), "string");
  assert.equal(syntaxFamilyForScopes(["source.x", "string.regexp.x"]), "string-special");
  assert.equal(syntaxFamilyForScopes(["source.x", "constant.numeric.integer"]), "value");
  assert.equal(syntaxFamilyForScopes(["source.x", "entity.name.function.x"]), "function");
  assert.equal(syntaxFamilyForScopes(["source.x", "keyword.operator.x"]), "punctuation");
  assert.equal(syntaxFamilyForScopes(["source.x", "comment.line", "punctuation.definition.comment"]), "comment");
  assert.equal(syntaxFamilyForScopes(["source.x", "unknownthing"]), undefined);
});

test("icon themes read only referenced images; fonts, escapes, oversized icons and root folders are reported", () => {
  const plan = planVsCodeIconThemeAssets(JSON.stringify(ICON_THEME), "extension/icons/theme.json");
  assert.equal(plan.assets.get("_file"), "extension/icons/file.svg");
  assert.equal(plan.assets.has("glyph"), false);
  assert.equal(plan.assets.has("escape"), false);
  const images = new Map<string, { base64: string; bytes: number }>();
  for (const [, entry] of plan.assets)
    images.set(entry, entry.endsWith("huge.svg") ? { base64: "", bytes: 70 * 1024 } : { base64: SVG("#123456").toString("base64"), bytes: 100 });
  const built = buildVsCodeIconTheme({
    id: "fixture-ns.quill-kit:quill-icons",
    label: "Quill Icons",
    plan,
    images,
    provenance: { source: "open-vsx", packageId: "fixture-ns.quill-kit" },
  });
  assert.ok(built.addon, built.error);
  const kinds = built.pieces.map((piece) => piece.kind);
  for (const kind of ["fontCharacter icons", "fonts", "icon paths", "large icons", "associations", "rootFolder", "hidesExplorerArrows"])
    assert.ok(kinds.includes(kind), `${kind} reported`);
  const theme = built.addon!;
  assert.equal(Object.keys(theme.icons).length, 9);
  const icon = (input: Parameters<typeof resolveThemeFileIcon>[1]) => resolveThemeFileIcon(theme, input);
  assert.equal(icon({ name: "index.d.ts", kind: "file" }), theme.icons.dts);
  assert.equal(icon({ name: "app.ts", kind: "file" }), theme.icons.ts);
  assert.equal(icon({ name: "app.ts", kind: "file", light: true }), theme.icons.light_ts);
  assert.equal(icon({ name: "readme.md", kind: "file" }), theme.icons.readme);
  assert.equal(icon({ name: "x.quill", kind: "file", languageId: "quill" }), theme.icons.quill);
  assert.equal(icon({ name: "huge.bigfile", kind: "file" }), theme.icons._file, "a skipped icon falls back to the theme's file icon");
  assert.equal(icon({ name: "Src", kind: "directory" }), theme.icons.src);
  assert.equal(icon({ name: "lib", kind: "directory", expanded: true }), theme.icons._folder_open);
  assert.equal(icon({ name: "lib", kind: "directory" }), theme.icons._folder);
  assert.equal(languageIdForFileName("main.rs"), "rust");
  assert.equal(languageIdForFileName("Dockerfile"), "dockerfile");
  assert.equal(languageIdForFileName("x.quill", [{ languageId: "quill", extensions: [".quill"] }]), "quill");
});

test("add-on records are validated: no script data URIs, no prototype keys, bounded sizes", () => {
  const base = {
    kind: "icon-theme",
    id: "a.b:c",
    label: "C",
    icons: { f: `data:image/svg+xml;base64,${SVG("#fff").toString("base64")}` },
    associations: { file: "f" },
    provenance: { source: "open-vsx" },
  };
  assert.ok(validateEditorAddon(base).ok);
  assert.equal(validateEditorAddon({ ...base, icons: { f: "data:text/html;base64,PHNjcmlwdD4=" } }).ok, false);
  assert.equal(validateEditorAddon({ ...base, icons: { f: "https://example.com/x.svg" } }).ok, false);
  assert.equal(validateEditorAddon({ ...base, extra: true }).ok, false);
  const grammar = {
    kind: "grammar",
    id: "a.b:source.q",
    languageId: "q",
    label: "Q",
    extensions: [".q"],
    filenames: [],
    scopeName: "source.q",
    grammar: { scopeName: "source.q", patterns: [] },
    provenance: { source: "open-vsx" },
  };
  assert.ok(validateEditorAddon(grammar).ok);
  assert.equal(validateEditorAddon({ ...grammar, grammar: JSON.parse('{"scopeName":"source.q","__proto__":{"x":1}}') }).ok, false);
  assert.equal(validateEditorAddon({ ...grammar, grammar: { scopeName: "source.q", patterns: "nope" } }).ok, false);
  assert.equal(validateEditorAddon({ ...grammar, grammar: { scopeName: "source.q", big: "x".repeat(1024 * 1024 + 10) } }).ok, false);
});

test("reading a package decompresses only declared declarative files and keeps the license verbatim", async () => {
  const registry = fakeRegistry("MIT");
  const pkg = await fetchOpenVsxAddonPackage({ fetch: registry.fetchImpl }, { namespace: "fixture-ns", name: "quill-kit" });
  assert.equal(pkg.detail.license, "MIT");
  assert.deepEqual(pkg.notRead, ["extension code", "contributes.commands"]);
  assert.equal(pkg.iconThemes.length, 1);
  assert.equal(pkg.iconThemes[0]!.images["extension/icons/huge.svg"]?.base64, "", "an oversized image is recorded by size only");
  assert.equal(pkg.iconThemes[0]!.images["extension/icons/unused.svg"], undefined);
  assert.equal(pkg.grammars.find((grammar) => grammar.entryPath.endsWith("notes.json"))?.skipReason, "The declared file is not in the package.");
  assert.equal(pkg.snippets[0]?.otherLanguages?.[0], "quill-ini");
  assert.equal(pkg.keybindings.length, 2);
  assert.equal(pkg.languages.length, 3);
  await assert.rejects(
    fetchOpenVsxAddonPackage({ fetch: registry.fetchImpl, isOffline: async () => true }, { namespace: "fixture-ns", name: "quill-kit" }),
    /offline/u,
  );
});

test("the package review lists every piece with its owner, status, license and conflicts", async () => {
  const registry = fakeRegistry("MIT");
  const pkg: OpenVsxAddonPackage = await fetchOpenVsxAddonPackage({ fetch: registry.fetchImpl }, { namespace: "fixture-ns", name: "quill-kit" });
  const review = reviewOpenVsxAddonPackage(pkg, {
    existingClipTitles: ["Quill block"],
    effectiveBindings: { openCommandCenter: ["CmdOrCtrl+k"] },
    installedAddonIds: ["fixture-ns.quill-kit:source.quill-ini"],
    treeSitterExtensions: [".ql"],
  });
  assert.equal(review.kind, "open-vsx-package");
  assert.equal(review.provenance.license, "MIT");
  assert.match(review.provenance.fileLabel ?? "", /Open VSX fixture-ns\.quill-kit v0\.4\.0/u);
  const clip = review.items.find((item) => item.clip?.title === "Quill block")!;
  assert.equal(clip.clip?.language, "quill");
  assert.equal(clip.selectedByDefault, false, "a clip-title conflict starts unchecked");
  assert.ok(review.items.some((item) => item.label === "Selected" && item.status === "unsupported"));
  assert.ok(review.notes.some((note) => /also declared for quill-ini/u.test(note)));
  const binding = review.items.find((item) => item.keybinding)!;
  assert.equal(binding.keybinding?.binding, "CmdOrCtrl+Shift+p");
  assert.equal(binding.selectedByDefault, true);
  assert.ok(review.items.some((item) => item.label === "fixture.doSomething" && item.status === "metadata-only"));
  const grammars = review.items.filter((item) => item.addon?.kind === "grammar");
  assert.deepEqual(grammars.map((item) => item.addon?.id), ["fixture-ns.quill-kit:source.quill", "fixture-ns.quill-kit:source.quill-ini"]);
  assert.match(grammars[0]!.conflict ?? "", /bundled grammar keeps highlighting \.ql/u);
  assert.equal(grammars[1]!.selectedByDefault, false, "reinstalling an installed add-on starts unchecked");
  const icons = review.items.find((item) => item.addon?.kind === "icon-theme")!;
  assert.equal(icons.applicable, true);
  assert.equal(icons.addon?.provenance.license, "MIT");
  assert.ok(review.items.some((item) => item.id === "not-read" && /extension code/u.test(item.detail)));
  assert.ok(review.items.every((item) => item.applicable === Boolean(item.clip || item.keybinding || item.addon)));
  const unlicensed = reviewOpenVsxAddonPackage(
    await fetchOpenVsxAddonPackage({ fetch: fakeRegistry(null).fetchImpl }, { namespace: "fixture-ns", name: "quill-kit" }),
  );
  assert.equal(unlicensed.provenance.license, undefined, "a missing license is never invented");
});

test("the Local Host store keeps validated data only, enforces ownership of the active icon theme and survives corruption", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-editor-addons-"));
  try {
    const store = createEditorAddonStore(() => root);
    const pkg = await fetchOpenVsxAddonPackage({ fetch: fakeRegistry().fetchImpl }, { namespace: "fixture-ns", name: "quill-kit" });
    const review = reviewOpenVsxAddonPackage(pkg);
    const grammar = review.items.find((item) => item.addon?.kind === "grammar")!.addon!;
    const icons = review.items.find((item) => item.addon?.kind === "icon-theme")!.addon!;
    await assert.rejects(store.install({ kind: "grammar", id: "x" }), /Not a valid editor add-on/u);
    const summary = await store.install(grammar);
    assert.equal(summary.kind, "grammar");
    await store.install(icons);
    await store.install(grammar); // replacing keeps one entry
    let list = await store.list();
    assert.deepEqual(list.addons.map((addon) => addon.kind), ["grammar", "icon-theme"]);
    assert.equal(list.activeIconThemeId, undefined, "installing never activates an icon theme");
    await assert.rejects(store.setActiveIconTheme(grammar.id), /not installed/u);
    list = await store.setActiveIconTheme(icons.id);
    assert.equal(list.activeIconThemeId, icons.id);
    const read = await store.read(grammar.id);
    assert.deepEqual(read, grammar);
    // A corrupted record is skipped, never repaired.
    const files = await readdir(join(root, "addons"));
    assert.equal(files.length, 2);
    const fresh = createEditorAddonStore(() => root);
    for (const file of files) await writeFile(join(root, "addons", file), '{"kind":"grammar"}');
    assert.deepEqual((await fresh.list()).addons, []);
    list = await store.remove(icons.id);
    assert.equal(list.activeIconThemeId, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("JetBrains keymaps translate only actions with an Orvlet equivalent", () => {
  const keymap = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Original test fixture -->
<keymap version="1" name="Fixture Keys" parent="$default">
  <action id="GotoAction"><keyboard-shortcut first-keystroke="shift meta A" /></action>
  <action id="ShowSettings"><keyboard-shortcut first-keystroke="meta COMMA" /><keyboard-shortcut first-keystroke="control alt S" /></action>
  <action id="ActivateTerminalToolWindow"><keyboard-shortcut first-keystroke="control K" second-keystroke="T" /></action>
  <action id="ZoomInIdeAction"><keyboard-shortcut first-keystroke="meta BACK_SPACE" /></action>
  <action id="Find"><keyboard-shortcut first-keystroke="meta F" /></action>
  <action id="EditorDuplicate" />
  <action id="ResetIdeZoom"><mouse-shortcut keystroke="meta button2" /></action>
</keymap>`;
  const translation = translateJetBrainsKeymapFile(keymap, { fileLabel: "Fixture.xml" });
  assert.equal(translation.error, undefined);
  assert.deepEqual(translation.bindings, [
    { commandId: "openCommandCenter", binding: "CmdOrCtrl+Shift+a", fromCommand: "GotoAction" },
    { commandId: "openSettings", binding: "CmdOrCtrl+,", fromCommand: "ShowSettings" },
  ]);
  const byKind = (kind: string) => translation.report.pieces.filter((piece) => piece.kind === kind);
  assert.equal(byKind("ShowSettings")[1]?.status, "metadata-only", "the additional shortcut is listed");
  assert.equal(byKind("ActivateTerminalToolWindow")[0]?.status, "unsupported");
  assert.match(byKind("ActivateTerminalToolWindow")[0]!.detail, /chord/u);
  assert.match(byKind("ZoomInIdeAction")[0]!.detail, /cannot serialize|can serialize/u);
  assert.equal(byKind("Find")[0]?.status, "metadata-only");
  assert.match(byKind("EditorDuplicate")[0]!.detail, /removes its inherited shortcuts/u);
  assert.match(byKind("ResetIdeZoom")[0]!.detail, /mouse-shortcut/u);
  assert.equal(convertJetBrainsKeystroke("control alt F7"), "Ctrl+Alt+F7");
  assert.equal(convertJetBrainsKeystroke("hyper X"), null);
  assert.equal(translateJetBrainsKeymapFile(`<!DOCTYPE x [<!ENTITY a "b">]><keymap/>`).error?.includes("DTD"), true);
  assert.match(translateJetBrainsKeymapFile("<plugin/>").error ?? "", /not a JetBrains keymap/u);

  const result = runCrossEditorImport("jetbrains-keymap", keymap, {
    fileLabel: "Fixture.xml",
    effectiveBindings: { toggleSidebar: ["CmdOrCtrl+,"] },
  });
  const applicable = result.items.filter((item) => item.applicable);
  assert.equal(applicable.length, 2);
  assert.equal(applicable[1]!.selectedByDefault, false, "a key bound to another command starts unchecked");
  assert.match(applicable[1]!.conflict ?? "", /already bound to toggleSidebar/u);
  assert.ok(result.notes.some((note) => /based on “\$default”/u.test(note)));
});

test("the manifest inspector and starter catalog name the new owners", () => {
  const report = inspectVsCodeExtensionManifest(MANIFEST);
  const byKind = new Map(report.pieces.map((piece) => [piece.kind, piece]));
  for (const kind of ["languages", "grammars", "iconThemes"]) assert.equal(byKind.get(kind)?.status, "translatable", kind);
  const ids = listBundledStarterCatalog()
    .filter((entry) => entry.kind === "editor-registry")
    .map((entry) => entry.id);
  assert.deepEqual(ids, EDITOR_ADDON_REGISTRIES.map((entry) => entry.id));
  assert.deepEqual(ids, [
    "registry:open-vsx-themes",
    "registry:open-vsx-icon-themes",
    "registry:open-vsx-languages",
    "registry:open-vsx-snippets",
    "registry:open-vsx-keymaps",
  ]);
  for (const entry of EDITOR_ADDON_REGISTRIES) {
    assert.match(entry.license, /own license/u);
    assert.match(entry.permissions, /None until you search/u);
  }
});

test("Nova syntax selectors fill the optional editor syntax tokens; the rest are reported by name", async () => {
  const { translateNovaThemeFile } = await import("../packages/shared/src/cross-editor-translation.ts");
  const result = translateNovaThemeFile(
    `meta { -theme-interface-style: light; }
meta.document { background-color: #fdfcf8; }
meta.text { color: #26323a; }
comment { color: #7a8691; font-style: italic; }
string { color: #2f7a3d; }
identifier.type { color: #8a4bb5; }
value.number { color: #b4572b; }
markup.heading { color: #1d4f91; }
keyword { color: tomato; }`,
    { fileLabel: "Fixture Paper.css" },
  );
  assert.equal(result.error, undefined);
  const light = result.theme?.light ?? {};
  assert.equal(light["syntax-comment"], "#7a8691");
  assert.equal(light["syntax-string"], "#2f7a3d");
  assert.equal(light["syntax-type"], "#8a4bb5");
  assert.equal(light["syntax-value"], "#b4572b");
  assert.equal(light["syntax-keyword"], "#ff6347", "named colors normalize to plain sRGB");
  assert.deepEqual(result.report.invalidColors, []);
  const syntaxPiece = result.report.unsupported.find((piece) => piece.kind === "syntaxSelectors");
  assert.deepEqual(syntaxPiece?.items, ["markup.heading"]);
  assert.equal(result.report.unsupported.find((piece) => piece.kind === "syntaxStyles")?.count, 1);
});
