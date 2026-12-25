// Real Electron acceptance of co-editing with several guests (specs/collab-coediting-multi-guest-row1247.md):
// builds the fixture Main (the real collab Main glue), the real preload, the sharing window (the real
// HostCoeditSession) and the real guest /coedit bundle, then runs one Electron process with an isolated
// HOME and the mock keychain. Two guest windows join with successive host-issued codes over loopback
// HTTPS, all three sides type at the same time, and the receipt records the converged text.
// Usage: node scripts/verify-collab-multi-guest.mjs [--build-only]
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "orvlet-collab-multi-guest-"));
const home = join(directory, "home");
await mkdir(home, { recursive: true });
// Runtime `createRequire` lookups (node-forge for the certificate) resolve from the bundle's folder.
await symlink(join(root, "node_modules"), join(directory, "node_modules"), "dir");

const nodeExternal = ["electron", "better-sqlite3", "node-pty", "@parcel/watcher"];
const common = { bundle: true, logLevel: "error", tsconfig: join(root, "packages/ui/tsconfig.json"), define: { "process.env.NODE_ENV": '"production"' } };
// Main: CommonJS, with import.meta.url mapped to the bundle's own file so `installCollab` finds
// ../collab-guest/coedit.global.js next to it, as in the packaged app.
await build({
  ...common,
  entryPoints: [join(root, "tests/fixtures/collab-multi-guest.electron.ts")],
  outfile: join(directory, "main/electron.js"),
  platform: "node",
  format: "cjs",
  external: nodeExternal,
  define: { ...common.define, "import.meta.url": "__fixtureImportMetaUrl" },
  banner: { js: 'const __fixtureImportMetaUrl = require("node:url").pathToFileURL(__filename).href;' },
});
await build({
  ...common,
  entryPoints: [join(root, "packages/desktop/src/preload/index.ts")],
  outfile: join(directory, "preload.js"),
  platform: "node",
  format: "cjs",
  external: nodeExternal,
});
await build({
  ...common,
  entryPoints: [join(root, "tests/fixtures/collab-multi-guest.renderer.ts")],
  outfile: join(directory, "renderer.js"),
  platform: "browser",
  format: "iife",
  target: "es2020",
});
await build({
  ...common,
  entryPoints: [join(root, "packages/desktop/src/renderer/collab-guest/coeditGuest.ts")],
  outfile: join(directory, "collab-guest/coedit.global.js"),
  platform: "browser",
  format: "iife",
  target: "es2020",
});
await writeFile(
  join(directory, "host.html"),
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; connect-src 'none'"><title>Orvlet multi-guest co-edit host</title><body><script src="renderer.js"></script></body></html>`,
);
console.log(`Collab multi-guest acceptance directory: ${directory}`);
if (process.argv.includes("--build-only")) process.exit(0);

await new Promise((resolve, reject) => {
  const child = spawn(require("electron"), ["--use-mock-keychain", join(directory, "main/electron.js")], {
    detached: true,
    stdio: "inherit",
    env: {
      ...process.env,
      NODE_PATH: join(root, "node_modules"),
      HOME: home,
      USERPROFILE: home,
      ORVLET_DATA_BASE_DIR: home,
      ORVLET_STORAGE_DIR: join(home, ".orvlet"),
      ORVLET_DESKTOP_HOME_DIR: home,
      ORVLET_COLLAB_FIXTURE_DIR: directory,
    },
  });
  const kill = () => {
    if (child.pid)
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
  };
  const timer = setTimeout(kill, 150_000);
  process.once("exit", kill);
  child.once("error", (error) => {
    clearTimeout(timer);
    process.off("exit", kill);
    kill();
    reject(error);
  });
  child.once("exit", (code, signal) => {
    clearTimeout(timer);
    process.off("exit", kill);
    kill();
    if (code === 0) resolve();
    else reject(new Error(`Electron fixture exited ${code ?? signal}`));
  });
});
const receipt = JSON.parse(await readFile(join(directory, "receipt.json"), "utf8"));
if (!receipt.passed || !receipt.converged.hostEqualsAlice || !receipt.converged.hostEqualsBob || !receipt.fingerprintVerifiedByGuests)
  throw new Error("Multi-guest convergence was not verified");
console.log(`Collab multi-guest receipt: ${join(directory, "receipt.json")}`);
