// Run with: pnpm exec tsx --test tests/ensure-electron-binary.test.ts
// scripts/ensure-electron-binary.mjs: an offline install that left node_modules/electron/dist with
// only LICENSES.chromium.html (pnpm side-effects cache) is restored from the local Electron cache,
// checksum-verified, with the system's extractor (electron's install.js uses extract-zip, which
// stalls on Node 26 and exits 0 with only the licenses file), without writing through pnpm's store
// links and without any download.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, link, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  electronCacheRoot,
  electronInstalled,
  ensureElectronBinary,
} from "../scripts/ensure-electron-binary.mjs";

const VERSION = "1.2.3";
const ZIP = `electron-v${VERSION}-darwin-arm64.zip`;
const BINARY = "Electron.app/Contents/MacOS/Electron";

async function brokenInstall(t: TestContext, { checksum }: { checksum?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-ensure-electron-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // What the cached zip holds.
  const content = join(root, "zip-content");
  await mkdir(join(content, "Electron.app/Contents/MacOS"), { recursive: true });
  await writeFile(join(content, BINARY), "#!/bin/sh\necho electron\n", { mode: 0o755 });
  await writeFile(join(content, "version"), VERSION);
  await writeFile(join(content, "LICENSES.chromium.html"), "licenses from the zip\n");
  const cacheRoot = join(root, "cache");
  await mkdir(join(cacheRoot, "0123abcd"), { recursive: true });
  const zipPath = join(cacheRoot, "0123abcd", ZIP);
  execFileSync("zip", ["-qry", zipPath, "."], { cwd: content });
  const digest = createHash("sha256").update(await readFile(zipPath)).digest("hex");
  // The broken package: dist/ holds one file hard-linked from "pnpm's store", no path.txt.
  const electronDir = join(root, "node_modules", "electron");
  await mkdir(join(electronDir, "dist"), { recursive: true });
  await writeFile(join(electronDir, "package.json"), JSON.stringify({ name: "electron", version: VERSION }));
  await writeFile(join(electronDir, "checksums.json"), JSON.stringify({ [ZIP]: checksum ?? digest }));
  const storeFile = join(root, "store-LICENSES.chromium.html");
  await writeFile(storeFile, "store copy\n");
  await link(storeFile, join(electronDir, "dist", "LICENSES.chromium.html"));
  return { electronDir, cacheRoot, storeFile, zipPath };
}

test("a dist/ with only the licenses file is restored from the cached zip, offline", async (t) => {
  const { electronDir, cacheRoot, storeFile } = await brokenInstall(t);
  assert.equal(electronInstalled(electronDir, VERSION, BINARY), false, "the broken install is detected");
  const result = await ensureElectronBinary({ electronDir, cacheRoot, platform: "darwin", arch: "arm64" });
  assert.equal(result.status, "restored", result.detail);
  assert.equal(electronInstalled(electronDir, VERSION, BINARY), true);
  assert.equal(await readFile(join(electronDir, "path.txt"), "utf8"), BINARY);
  assert.equal((await stat(join(electronDir, "dist", BINARY))).mode & 0o111, 0o111, "the binary stays executable");
  // The store's file was unlinked from dist/, never written through.
  assert.equal(await readFile(storeFile, "utf8"), "store copy\n");
  assert.equal(await readFile(join(electronDir, "dist", "LICENSES.chromium.html"), "utf8"), "licenses from the zip\n");

  const again = await ensureElectronBinary({ electronDir, cacheRoot, platform: "darwin", arch: "arm64" });
  assert.equal(again.status, "installed", "a complete install is left alone");
});

test("a zip that does not match electron's checksums.json changes nothing", async (t) => {
  const { electronDir, cacheRoot } = await brokenInstall(t, { checksum: "0".repeat(64) });
  const result = await ensureElectronBinary({ electronDir, cacheRoot, platform: "darwin", arch: "arm64" });
  assert.equal(result.status, "missing");
  assert.match(result.detail, /does not match/u);
  assert.equal(existsSync(join(electronDir, "path.txt")), false);
  assert.equal(existsSync(join(electronDir, "dist", "LICENSES.chromium.html")), true, "dist/ is untouched");
});

test("no cached zip: nothing is downloaded or changed, and the online command is named", async (t) => {
  const { electronDir } = await brokenInstall(t);
  const empty = await mkdtemp(join(tmpdir(), "orvlet-ensure-electron-empty-"));
  t.after(() => rm(empty, { recursive: true, force: true }));
  const result = await ensureElectronBinary({ electronDir, cacheRoot: empty, platform: "darwin", arch: "arm64" });
  assert.equal(result.status, "missing");
  assert.match(result.detail, /install\.js/u);
  assert.equal(existsSync(join(electronDir, "path.txt")), false);
});

test("the cache root follows @electron/get's defaults and electron_config_cache", () => {
  assert.equal(electronCacheRoot({}, "darwin", "/Users/me"), "/Users/me/Library/Caches/electron");
  assert.equal(electronCacheRoot({}, "linux", "/home/me"), "/home/me/.cache/electron");
  assert.equal(electronCacheRoot({ XDG_CACHE_HOME: "/xdg" }, "linux", "/home/me"), "/xdg/electron");
  assert.equal(electronCacheRoot({ electron_config_cache: "/custom" }, "darwin", "/Users/me"), "/custom");
});

test("bootstrap checks Electron after install and aborts before preparing helpers on an incomplete install", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-bootstrap-electron-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scripts = join(root, "scripts");
  await mkdir(scripts);
  const entry = join(scripts, "bootstrap.mjs");
  await copyFile(new URL("../scripts/bootstrap.mjs", import.meta.url), entry);
  // Record order without installing packages, accessing the network or launching Electron.
  await writeFile(join(scripts, "spawn-command.mjs"), [
    'import { basename } from "node:path";',
    'export function runCommand(file, args) {',
    '  const step = file === process.execPath ? basename(args[0]) : args.join(" ");',
    '  console.log(step);',
    '  if (step === "ensure-electron-binary.mjs" && process.env.INCOMPLETE) process.exit(1);',
    '}',
  ].join("\n"));
  const run = (env: Record<string, string>) => promisify(execFile)(process.execPath, [entry], { cwd: root, env });
  await assert.rejects(run({}), /incomplete.*apps\/orvlet-cli\/package\.json/iu);
  const cli = join(root, "apps", "orvlet-cli");
  await mkdir(cli, { recursive: true });
  await writeFile(join(cli, "package.json"), "{}");
  const result = await run({});
  assert.doesNotMatch(result.stdout, /submodule/u);
  assert.match(result.stdout, /^install\nensure-electron-binary\.mjs\nprepare:desktop-runtime\nrun build:bootstrap/u);
  await assert.rejects(run({ INCOMPLETE: "1" }), (error: { stdout: string }) => {
    assert.match(error.stdout, /install\nensure-electron-binary\.mjs\n$/u);
    assert.doesNotMatch(error.stdout, /prepare:desktop-runtime/u);
    return true;
  });
  for (const key of ["ELECTRON_SKIP_BINARY_DOWNLOAD", "ELECTRON_OVERRIDE_DIST_PATH"]) {
    const skipped = await run({ [key]: "1" });
    assert.doesNotMatch(skipped.stdout, /ensure-electron-binary/u);
    assert.match(skipped.stdout, /install\nprepare:desktop-runtime/u);
  }
});
