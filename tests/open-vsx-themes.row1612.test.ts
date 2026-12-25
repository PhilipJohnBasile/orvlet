// Run with: pnpm exec tsx --test tests/open-vsx-themes.row1612.test.ts
// Row 1612 (specs/cross-editor-compatibility.md, "Open VSX color themes"): the Local Host's two
// explicit Open VSX operations. Search hits only the fixed registry host and the Themes category;
// reading a package follows redirects only to allowed registry hosts, stays under the size cap,
// decompresses only package.json and the declared theme JSON files (never extension code), keeps
// the registry's license verbatim, and is refused offline. A fetched theme translates through the
// existing VS Code theme translator with that license as provenance.
import assert from "node:assert/strict";
import test from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { translateVsCodeThemeFile } from "../packages/shared/src/cross-editor-translation.ts";
import {
  OPEN_VSX_MAX_PACKAGE_BYTES,
  buildOpenVsxDetailUrl,
  buildOpenVsxThemeSearchUrl,
  isAllowedOpenVsxDownloadUrl,
  selectDeclaredThemeFiles,
} from "../packages/shared/src/open-vsx.ts";
import { fetchOpenVsxThemePackage, searchOpenVsxThemes } from "../packages/services/src/open-vsx/openVsxThemes.ts";
import { listBundledStarterCatalog } from "../packages/shared/src/cross-editor-catalog.ts";

/** A minimal ZIP writer (deflate or stored) so the fixture package is original test data. */
function zip(files: { path: string; data: Buffer; corruptCrc?: boolean; stored?: boolean }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.path, "utf8");
    const body = file.stored ? file.data : deflateRawSync(file.data);
    const crc = (crc32(file.data) ^ (file.corruptCrc ? 0xffff : 0)) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(file.stored ? 0 : 8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(file.stored ? 0 : 8, 10);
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

const THEME = JSON.stringify({
  name: "Fixture Lagoon",
  type: "dark",
  colors: { "editor.background": "#0b1d26", "editor.foreground": "#d7e9f0", "minimap.background": "#000000" },
  tokenColors: [{ scope: "string", settings: { foreground: "#a3d9a5" } }],
});

const MANIFEST = {
  name: "lagoon-theme",
  publisher: "fixture-ns",
  main: "./extension.js",
  contributes: {
    themes: [
      { label: "Fixture Lagoon", uiTheme: "vs-dark", path: "./themes/lagoon.json" },
      { label: "Escapes", uiTheme: "vs-dark", path: "../../outside.json" },
      { label: "Old format", uiTheme: "vs", path: "./themes/old.tmTheme" },
    ],
    commands: [{ command: "lagoon.hello", title: "Hello" }],
  },
};

function packageZip() {
  return zip([
    { path: "extension.vsixmanifest", data: Buffer.from("<PackageManifest/>") },
    { path: "extension/package.json", data: Buffer.from(JSON.stringify(MANIFEST)) },
    { path: "extension/themes/lagoon.json", data: Buffer.from(THEME) },
    // Extension code with a deliberately broken checksum: reading it would throw, so a
    // successful fetch proves it was never decompressed.
    { path: "extension/extension.js", data: Buffer.from("require('child_process').exec('touch /tmp/pwned')"), corruptCrc: true },
  ]);
}

interface Call {
  url: string;
  redirect?: RequestRedirect;
}

function fakeRegistry(options: { license?: string | null; redirectTo?: string; bytes?: Buffer; namespace?: string } = {}) {
  const calls: Call[] = [];
  const bytes = options.bytes ?? packageZip();
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, ...(init?.redirect ? { redirect: init.redirect } : {}) });
    if (url.startsWith("https://open-vsx.org/api/-/search")) {
      return Response.json({
        offset: 0,
        totalSize: 2,
        extensions: [
          { namespace: "fixture-ns", name: "lagoon-theme", version: "1.2.3", displayName: "Lagoon", verified: true },
          { namespace: "../bad", name: "x", version: "1" },
        ],
      });
    }
    if (url === "https://open-vsx.org/api/fixture-ns/lagoon-theme") {
      return Response.json({
        namespace: options.namespace ?? "fixture-ns",
        name: "lagoon-theme",
        version: "1.2.3",
        displayName: "Lagoon",
        ...(options.license === null ? {} : { license: options.license ?? "MIT" }),
        files: { download: "https://open-vsx.org/api/fixture-ns/lagoon-theme/1.2.3/file/fixture-ns.lagoon-theme-1.2.3.vsix" },
      });
    }
    if (url.endsWith(".vsix") && url.startsWith("https://open-vsx.org/")) {
      return new Response(null, {
        status: 302,
        headers: { location: options.redirectTo ?? "https://openvsx.eclipsecontent.org/fixture-ns/lagoon-theme/1.2.3/p.vsix" },
      });
    }
    if (url.startsWith("https://openvsx.eclipsecontent.org/")) return new Response(bytes);
    return new Response("not found", { status: 404 });
  };
  return { calls, fetchImpl };
}

test("URLs: fixed host, Themes category, identifier shape enforced, download host allowlist", () => {
  const search = new URL(buildOpenVsxThemeSearchUrl({ query: "  nord  ", offset: 20 }));
  assert.equal(search.origin, "https://open-vsx.org");
  assert.equal(search.pathname, "/api/-/search");
  assert.equal(search.searchParams.get("query"), "nord");
  assert.equal(search.searchParams.get("category"), "Themes");
  assert.equal(search.searchParams.get("offset"), "20");
  assert.equal(buildOpenVsxDetailUrl("a-b", "c.d"), "https://open-vsx.org/api/a-b/c.d");
  assert.throws(() => buildOpenVsxDetailUrl("../evil", "x"), /identifier/u);
  assert.equal(isAllowedOpenVsxDownloadUrl("https://openvsx.eclipsecontent.org/a.vsix"), true);
  assert.equal(isAllowedOpenVsxDownloadUrl("http://open-vsx.org/a.vsix"), false);
  assert.equal(isAllowedOpenVsxDownloadUrl("https://evil.example/a.vsix"), false);
  assert.equal(isAllowedOpenVsxDownloadUrl("https://user:pw@open-vsx.org/a.vsix"), false);
});

test("declared theme selection: only JSON themes inside the extension folder", () => {
  const selection = selectDeclaredThemeFiles(MANIFEST);
  assert.deepEqual(selection.themes, [{ label: "Fixture Lagoon", uiTheme: "vs-dark", entryPath: "extension/themes/lagoon.json" }]);
  assert.deepEqual(
    selection.skipped.map((entry) => entry.label),
    ["Escapes", "Old format"],
    "an escaping path and a .tmTheme are listed, not read",
  );
});

test("search: one request to the fixed host; malformed entries skipped; refused offline", async () => {
  const registry = fakeRegistry();
  const result = await searchOpenVsxThemes({ fetch: registry.fetchImpl }, { query: "lagoon" });
  assert.equal(registry.calls.length, 1);
  assert.deepEqual(result.listings.map((listing) => `${listing.namespace}.${listing.name}`), ["fixture-ns.lagoon-theme"]);
  assert.equal(result.listings[0]?.verified, true);
  assert.equal(result.skipped, 1);
  const offline = fakeRegistry();
  await assert.rejects(
    searchOpenVsxThemes({ fetch: offline.fetchImpl, isOffline: async () => true }, { query: "x" }),
    /offline mode/u,
  );
  assert.equal(offline.calls.length, 0, "offline mode sends nothing");
});

test("package read: allowed redirect, only manifest + theme decompressed, license verbatim", async () => {
  const registry = fakeRegistry();
  const pkg = await fetchOpenVsxThemePackage({ fetch: registry.fetchImpl }, { namespace: "fixture-ns", name: "lagoon-theme" });
  assert.deepEqual(
    registry.calls.map((call) => new URL(call.url).host),
    ["open-vsx.org", "open-vsx.org", "openvsx.eclipsecontent.org"],
  );
  assert.ok(registry.calls.slice(1).every((call) => call.redirect === "manual"), "redirects are followed by hand");
  assert.equal(pkg.detail.license, "MIT");
  assert.deepEqual(pkg.themes.map((theme) => [theme.label, theme.fileLabel, theme.uiTheme]), [["Fixture Lagoon", "lagoon.json", "vs-dark"]]);
  assert.equal(pkg.themes[0]?.text, THEME);
  assert.deepEqual(pkg.skipped.map((entry) => entry.label), ["Escapes", "Old format"]);
  assert.deepEqual(pkg.notRead, ["extension code", "contributes.commands"]);

  const translation = translateVsCodeThemeFile(pkg.themes[0]!.text, {
    fileLabel: pkg.themes[0]!.fileLabel,
    publisher: pkg.detail.namespace,
    license: pkg.detail.license,
    uiTheme: pkg.themes[0]!.uiTheme,
  });
  assert.equal(translation.theme?.name, "Fixture Lagoon");
  assert.equal(translation.report.provenance.license, "MIT");
  assert.equal(translation.report.provenance.publisher, "fixture-ns");
  assert.ok(translation.report.ignoredColorKeys.includes("minimap.background"));
});

test("package read refusals: foreign redirect host, oversize, mismatched package, no license invented", async () => {
  const foreign = fakeRegistry({ redirectTo: "https://evil.example/p.vsix" });
  await assert.rejects(
    fetchOpenVsxThemePackage({ fetch: foreign.fetchImpl }, { namespace: "fixture-ns", name: "lagoon-theme" }),
    /host that is not allowed/u,
  );
  assert.ok(!foreign.calls.some((call) => call.url.includes("evil.example")), "the foreign host is never contacted");

  const huge = fakeRegistry({ bytes: Buffer.alloc(OPEN_VSX_MAX_PACKAGE_BYTES + 1) });
  await assert.rejects(
    fetchOpenVsxThemePackage({ fetch: huge.fetchImpl }, { namespace: "fixture-ns", name: "lagoon-theme" }),
    /too large/u,
  );

  const other = fakeRegistry({ namespace: "someone-else" });
  await assert.rejects(
    fetchOpenVsxThemePackage({ fetch: other.fetchImpl }, { namespace: "fixture-ns", name: "lagoon-theme" }),
    /different package/u,
  );

  const unlicensed = fakeRegistry({ license: null });
  const pkg = await fetchOpenVsxThemePackage({ fetch: unlicensed.fetchImpl }, { namespace: "fixture-ns", name: "lagoon-theme" });
  assert.equal(pkg.detail.license, undefined, "a missing license stays missing");

  const offline = fakeRegistry();
  await assert.rejects(
    fetchOpenVsxThemePackage({ fetch: offline.fetchImpl, isOffline: async () => true }, { namespace: "fixture-ns", name: "lagoon-theme" }),
    /offline mode/u,
  );
  assert.equal(offline.calls.length, 0);
});

test("starter catalog lists Open VSX as a not-loaded open registry with license and permission policy", () => {
  const entry = listBundledStarterCatalog().find((candidate) => candidate.id === "registry:open-vsx-themes");
  assert.ok(entry);
  assert.equal(entry.kind, "editor-registry");
  assert.match(entry.source, /open-vsx\.org/u);
  assert.match(entry.license, /own license, shown before/u);
  assert.match(entry.permissions, /None until you search/u);
  assert.match(entry.detail, /never extracted or run/u);
});
