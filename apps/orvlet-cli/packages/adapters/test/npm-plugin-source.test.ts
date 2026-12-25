// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/npm-plugin-source.test.ts
// specs/plugin-sources.md "npm package sources": `npm:<spec>` parses to an npm source; unsupported
// specs are refused before npm runs; a local .tgz of a one-plugin package and of a marketplace
// package installs through the real adapter with `npm pack --ignore-scripts`. No network: npm runs
// with `npm_config_offline=true` against local package files only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  addMarketplace,
  describeMarketplacePlugin,
  installMarketplacePlugin,
  loadKnownMarketplacesSync,
  parseMarketplaceSourceInput,
  resolveInstalledPluginRoot,
} from "../src/plugins/marketplace.ts";
import { measureUnpackedSize, NPM_PACKAGE_MAX_UNPACKED_BYTES, npmPackageMarketplaceName, npmPackArgs, parseNpmSourceSpec } from "../src/plugins/npm-source.ts";

process.env.npm_config_offline = "true";

async function packageTarball(t: test.TestContext, files: Record<string, string>): Promise<{ tgz: string; marker: string }> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-npm-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const marker = join(root, "script-ran");
  const pkg = join(root, "package");
  const all = {
    ...files,
    // A script that must never run: npm pack of a tarball is fetched with --ignore-scripts.
    "package.json": JSON.stringify({
      name: "orvlet-plugin-fixture",
      version: "1.0.0",
      scripts: { prepack: `node -e "require('fs').writeFileSync('${marker}', 'x')"`, postinstall: `node -e "require('fs').writeFileSync('${marker}', 'x')"` },
    }),
  };
  for (const [path, text] of Object.entries(all)) {
    await mkdir(join(pkg, path, ".."), { recursive: true });
    await writeFile(join(pkg, path), text);
  }
  const tgz = join(root, "orvlet-plugin-fixture-1.0.0.tgz");
  execFileSync("tar", ["-czf", tgz, "-C", root, "package"]);
  return { tgz, marker };
}

test("npm specs: registry names and local .tgz only, refused before npm runs", async () => {
  assert.deepEqual(await parseMarketplaceSourceInput("npm:orvlet-plugin-foo"), { source: "npm", package: "orvlet-plugin-foo" });
  assert.deepEqual(await parseMarketplaceSourceInput("npm:@scope/pkg@^1.2.0"), { source: "npm", package: "@scope/pkg@^1.2.0" });
  assert.deepEqual(await parseMarketplaceSourceInput("npm:/tmp/x/pkg-1.0.0.tgz"), { source: "npm", package: "/tmp/x/pkg-1.0.0.tgz" });
  for (const bad of [
    "npm:--registry=https://evil.example",
    "npm:git+https://github.com/a/b.git",
    "npm:github:a/b",
    "npm:file:../x",
    "npm:https://example.com/x.tgz",
    "npm:alias@npm:other",
    "npm:two words",
    "npm:/tmp/dir",
    "npm:",
  ]) {
    await assert.rejects(parseMarketplaceSourceInput(bad), /npm sources|\.tgz/, bad);
  }
  assert.deepEqual(npmPackArgs("pkg@1", "/tmp/d"), ["pack", "--ignore-scripts", "--json", "--pack-destination", "/tmp/d", "--", "pkg@1"]);
  assert.equal(npmPackageMarketplaceName("@Scope/Pkg@^1.0.0"), "scope-pkg");
  assert.equal(npmPackageMarketplaceName("/x/orvlet-plugin-fixture-1.0.0.tgz"), "orvlet-plugin-fixture-1.0.0");
  assert.equal(parseNpmSourceSpec(" pkg "), "pkg");
});

test("a one-plugin npm package installs with its skills, extension and theme; no script runs", async (t) => {
  const { tgz, marker } = await packageTarball(t, {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "fixture", version: "1.0.0", description: "Fixture plugin" }),
    "skills/hello/SKILL.md": "---\nname: hello\ndescription: Says hello\n---\nSay hello.\n",
    "extensions/greet.ts": "export default function (orvlet) { orvlet.log('hi'); }\n",
    "themes/night.json": JSON.stringify({ name: "Night", dark: { background: "#011627" } }),
  });
  const storageRoot = await mkdtemp(join(tmpdir(), "orvlet-npm-storage-"));
  t.after(() => rm(storageRoot, { recursive: true, force: true }));

  const source = await parseMarketplaceSourceInput(`npm:${tgz}`);
  const record = await addMarketplace({ source, storageRoot });
  assert.equal(record.id, "orvlet-plugin-fixture-1.0.0");
  assert.deepEqual(loadKnownMarketplacesSync(storageRoot)[0]?.source, { source: "npm", package: tgz });

  const described = await describeMarketplacePlugin({ marketplace: record.id, name: "fixture", storageRoot });
  assert.deepEqual(described.diagnostics.filter((item) => item.severity === "error"), []);
  const installed = await installMarketplacePlugin({ marketplace: record.id, name: "fixture", storageRoot });
  assert.deepEqual(installed.closure, [`fixture@${record.id}`]);
  const root = resolveInstalledPluginRoot(storageRoot, installed.installed[0]!);
  assert.match(await readFile(join(root, "skills", "hello", "SKILL.md"), "utf8"), /Say hello/);
  assert.ok(existsSync(join(root, "extensions", "greet.ts")), "extension bundled");
  assert.ok(existsSync(join(root, "themes", "night.json")), "theme bundled");
  assert.equal(existsSync(marker), false, "no package script ran");
});

test("an npm package with a marketplace manifest is a marketplace", async (t) => {
  const { tgz } = await packageTarball(t, {
    ".claude-plugin/marketplace.json": JSON.stringify({
      name: "npm-market",
      owner: { name: "Fixture" },
      plugins: [{ name: "inner", source: "./plugins/inner" }],
    }),
    "plugins/inner/.claude-plugin/plugin.json": JSON.stringify({ name: "inner", version: "1.0.0" }),
    "plugins/inner/skills/one/SKILL.md": "---\nname: one\ndescription: One\n---\nOne.\n",
  });
  const storageRoot = await mkdtemp(join(tmpdir(), "orvlet-npm-storage-"));
  t.after(() => rm(storageRoot, { recursive: true, force: true }));
  const record = await addMarketplace({ source: { source: "npm", package: tgz }, storageRoot });
  assert.equal(record.id, "npm-market");
  const installed = await installMarketplacePlugin({ marketplace: record.id, name: "inner", storageRoot });
  assert.deepEqual(installed.closure, ["inner@npm-market"]);
  assert.match(await readFile(join(resolveInstalledPluginRoot(storageRoot, installed.installed[0]!), "skills", "one", "SKILL.md"), "utf8"), /One\./);
});

test("a package without a manifest is refused", async (t) => {
  const { tgz } = await packageTarball(t, { "README.md": "nothing" });
  const storageRoot = await mkdtemp(join(tmpdir(), "orvlet-npm-storage-"));
  t.after(() => rm(storageRoot, { recursive: true, force: true }));
  await assert.rejects(addMarketplace({ source: { source: "npm", package: tgz }, storageRoot }), /no marketplace or plugin manifest/);
  assert.deepEqual(loadKnownMarketplacesSync(storageRoot), []);
});

test("the package is fetched with npm: without npm the source is refused", async (t) => {
  const { tgz } = await packageTarball(t, { ".claude-plugin/plugin.json": JSON.stringify({ name: "fixture", version: "1.0.0" }) });
  const storageRoot = await mkdtemp(join(tmpdir(), "orvlet-npm-storage-"));
  t.after(() => rm(storageRoot, { recursive: true, force: true }));
  process.env.ORVLET_NPM_BINARY = join(storageRoot, "no-npm-here");
  t.after(() => {
    delete process.env.ORVLET_NPM_BINARY;
  });
  await assert.rejects(addMarketplace({ source: { source: "npm", package: tgz }, storageRoot }), /npm is not installed on this computer/);
});

test("the unpacked size of a package is measured and capped before extraction", async (t) => {
  const { tgz } = await packageTarball(t, { "big.bin": "0".repeat(2 * 1024 * 1024) });
  const size = await measureUnpackedSize(tgz, 64 * 1024 * 1024);
  assert.ok(size !== null && size > 2 * 1024 * 1024);
  assert.equal(await measureUnpackedSize(tgz, 1024 * 1024), null);
  assert.equal(NPM_PACKAGE_MAX_UNPACKED_BYTES, 256 * 1024 * 1024);
});
