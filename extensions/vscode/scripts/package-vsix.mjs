// Builds out/orvlet-vscode-<version>.vsix (specs/ide-companion.md, "Goal and non-goals"): the
// bundled extension, a package.json without development fields, the Apache-2.0 license and the
// license texts of every third-party package the bundle contains (found from esbuild's metafile).
// It never installs anything; the user installs the file (`code --install-extension <file>`).
import { build } from "esbuild";
import { mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createZip } from "./zip.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(root, "..", "..");

function xml(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The package directory (inside node_modules) of a bundled input, or null for first-party code. */
function packageDirOf(input) {
  const marker = "node_modules/";
  const index = input.lastIndexOf(marker);
  if (index < 0) return null;
  const rest = input.slice(index + marker.length).split("/");
  const name = rest[0]?.startsWith("@") ? `${rest[0]}/${rest[1]}` : rest[0];
  return name ? path.resolve(root, input.slice(0, index + marker.length), name) : null;
}

async function licenseTextOf(dir) {
  const files = await readdir(dir);
  const file = files.find((name) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(name));
  return file ? readFile(path.join(dir, file), "utf8") : null;
}

async function thirdPartyNotices(metafile) {
  const dirs = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    const dir = packageDirOf(input);
    if (dir) dirs.add(dir);
  }
  const sections = [];
  for (const dir of [...dirs].sort()) {
    const pkg = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
    if (String(pkg.name).startsWith("@orvlet/")) continue;
    const text = await licenseTextOf(dir);
    if (!text) throw new Error(`No license file found for bundled package ${pkg.name}@${pkg.version}`);
    sections.push(`${pkg.name}@${pkg.version} (${pkg.license})\n\n${text.trim()}\n`);
  }
  return [
    "Third-party software bundled in dist/extension.js",
    "",
    ...sections.map((section) => `${"-".repeat(72)}\n${section}`),
  ].join("\n");
}

export async function packageVsix() {
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const result = await build({
    entryPoints: [path.join(root, "src", "extension.ts")],
    absWorkingDir: root,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node18",
    external: ["vscode"],
    minify: true,
    legalComments: "eof",
    metafile: true,
    write: false,
    logLevel: "warning",
  });
  const bundle = result.outputFiles[0].contents;
  // The sources are ES modules; the bundle is CommonJS, so the published manifest has no "type".
  const { scripts: _scripts, devDependencies: _dev, private: _private, type: _type, ...published } = manifest;
  const files = [
    ["extension/package.json", Buffer.from(`${JSON.stringify(published, null, 2)}\n`)],
    ["extension/dist/extension.js", Buffer.from(bundle)],
    ["extension/LICENSE.txt", await readFile(path.join(repoRoot, "LICENSE"))],
    ["extension/THIRD-PARTY-NOTICES.txt", Buffer.from(await thirdPartyNotices(result.metafile))],
  ];
  const vsixManifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${xml(manifest.name)}" Version="${xml(manifest.version)}" Publisher="${xml(manifest.publisher)}" />
    <DisplayName>${xml(manifest.displayName)}</DisplayName>
    <Description xml:space="preserve">${xml(manifest.description)}</Description>
    <Tags></Tags>
    <Categories>${xml(manifest.categories.join(","))}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${xml(manifest.engines.vscode)}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="${xml(manifest.extensionKind.join(","))}" />
      <Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />
    </Properties>
    <License>extension/LICENSE.txt</License>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE.txt" Addressable="true" />
  </Assets>
</PackageManifest>
`;
  const contentTypes = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension=".json" ContentType="application/json" /><Default Extension=".js" ContentType="application/javascript" /><Default Extension=".txt" ContentType="text/plain" /><Default Extension=".vsixmanifest" ContentType="text/xml" /></Types>
`;
  const zip = createZip([
    ["extension.vsixmanifest", Buffer.from(vsixManifest)],
    ["[Content_Types].xml", Buffer.from(contentTypes)],
    ...files,
  ]);
  const outDir = path.join(root, "out");
  await mkdir(outDir, { recursive: true });
  const outFile = path.join(outDir, `${manifest.name}-${manifest.version}.vsix`);
  await writeFile(outFile, zip);
  return { outFile, entries: [...files.map(([name]) => name), "extension.vsixmanifest", "[Content_Types].xml"] };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { outFile } = await packageVsix();
  console.log(`Wrote ${path.relative(process.cwd(), outFile)} (not installed; use code --install-extension)`);
}
