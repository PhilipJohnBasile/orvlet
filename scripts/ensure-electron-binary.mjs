#!/usr/bin/env node
// Restores the Electron binary in node_modules/electron from the local Electron download cache,
// offline. Observed with Node 26.9 and electron 41.0.3: electron's install.js extracts the cached zip
// with extract-zip 2.0.1, which stalls after the first entry (LICENSES.chromium.html); the event
// loop drains and install.js exits 0 with no binary and no path.txt, so `require("electron")`
// throws "Electron failed to install correctly", and pnpm's side-effects cache then keeps that
// incomplete dist/ for later installs. This does what install.js does, without its download step
// and with the system's extractor (ditto on macOS, unzip elsewhere, which keep the app bundle's
// symbolic links): it finds the zip for the installed version in the cache @electron/get fills,
// checks its SHA-256 against electron's own checksums.json, replaces dist/ (unlinking, never
// writing through, files linked from pnpm's store) and writes path.txt. It never downloads; with no
// cached zip it says what to run instead.
//
// Usage: node scripts/ensure-electron-binary.mjs   (exit 0: installed or restored; 1: not possible)
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The executable's path inside dist/, as electron's install.js names it. */
export function electronPlatformPath(platform) {
  switch (platform) {
    case "mas":
    case "darwin":
      return "Electron.app/Contents/MacOS/Electron";
    case "freebsd":
    case "openbsd":
    case "linux":
      return "electron";
    case "win32":
      return "electron.exe";
    default:
      throw new Error(`Electron builds are not available on platform: ${platform}`);
  }
}

/** The cache @electron/get uses by default (env-paths "electron", suffix ""), or electron_config_cache. */
export function electronCacheRoot(env = process.env, platform = process.platform, home = homedir()) {
  if (env.electron_config_cache) return env.electron_config_cache;
  if (platform === "darwin") return join(home, "Library", "Caches", "electron");
  if (platform === "win32") return join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "electron", "Cache");
  return join(env.XDG_CACHE_HOME ?? join(home, ".cache"), "electron");
}

/** Same test as electron's install.js: dist/version, path.txt and the executable all agree. */
export function electronInstalled(electronDir, version, platformPath) {
  try {
    if (readFileSync(join(electronDir, "dist", "version"), "utf8").replace(/^v/u, "") !== version) return false;
    if (readFileSync(join(electronDir, "path.txt"), "utf8") !== platformPath) return false;
  } catch {
    return false;
  }
  return existsSync(join(electronDir, "dist", platformPath));
}

/** The cached zip for this version, platform and arch: in the cache root or one hashed folder below. */
export function findCachedZip(cacheRoot, name) {
  if (!existsSync(cacheRoot)) return null;
  if (existsSync(join(cacheRoot, name))) return join(cacheRoot, name);
  for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
    if (entry.isDirectory() && existsSync(join(cacheRoot, entry.name, name))) return join(cacheRoot, entry.name, name);
  }
  return null;
}

function sha256(path) {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolvePromise(hash.digest("hex")));
  });
}

/** Extracts with the system's tool: ditto on macOS, unzip elsewhere. */
export async function systemExtract(zipPath, { dir }) {
  const [command, args] =
    process.platform === "darwin" ? ["ditto", ["-x", "-k", zipPath, dir]] : ["unzip", ["-q", "-o", zipPath, "-d", dir]];
  await promisify(execFile)(command, args, { timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
}

/**
 * Restores dist/ from the cached zip when it is incomplete. Returns { status, detail }: status is
 * "installed" (nothing to do), "restored" or "missing" (no verified zip; nothing was changed).
 */
export async function ensureElectronBinary({
  electronDir,
  platform = process.platform,
  arch = process.arch,
  cacheRoot = electronCacheRoot(),
  extract = systemExtract,
} = {}) {
  const { version } = JSON.parse(readFileSync(join(electronDir, "package.json"), "utf8"));
  const platformPath = electronPlatformPath(platform);
  if (electronInstalled(electronDir, version, platformPath)) {
    return { status: "installed", detail: `Electron ${version} is installed (${join(electronDir, "dist", platformPath)}).` };
  }
  const zipName = `electron-v${version}-${platform}-${arch}.zip`;
  const zipPath = findCachedZip(cacheRoot, zipName);
  if (!zipPath) {
    return {
      status: "missing",
      detail: `${zipName} is not in ${cacheRoot}. Nothing was changed. With network access run: node ${join(electronDir, "install.js")}`,
    };
  }
  const checksums = JSON.parse(readFileSync(join(electronDir, "checksums.json"), "utf8"));
  const expected = checksums[zipName];
  const actual = await sha256(zipPath);
  if (!expected || expected !== actual) {
    return { status: "missing", detail: `${zipPath} does not match electron's checksums.json (${actual}). Nothing was changed.` };
  }
  const dist = join(electronDir, "dist");
  // rm unlinks: a file that pnpm hard-linked from its store keeps its content there.
  await rm(dist, { recursive: true, force: true });
  await mkdir(dist, { recursive: true });
  await extract(zipPath, { dir: dist });
  if (existsSync(join(dist, "electron.d.ts"))) await rename(join(dist, "electron.d.ts"), join(electronDir, "electron.d.ts"));
  await writeFile(join(electronDir, "path.txt"), platformPath);
  if (!electronInstalled(electronDir, version, platformPath)) {
    return { status: "missing", detail: `${zipPath} did not contain ${platformPath} for Electron ${version}.` };
  }
  return { status: "restored", detail: `Restored Electron ${version} from ${zipPath} (SHA-256 ${actual}).` };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const electronDir = dirname(createRequire(join(repoRoot, "packages", "desktop", "package.json")).resolve("electron/package.json"));
  const result = await ensureElectronBinary({ electronDir });
  console.log(result.detail);
  if (result.status === "missing") process.exitCode = 1;
}
