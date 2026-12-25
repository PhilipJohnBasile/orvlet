// One disposable Electron instance, real local settings and the rebuilt native Engine.
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "orvlet-engine-monitor-"));
const home = join(directory, "home");
await mkdir(home, { recursive: true });
for (const [name, extension, platform, format] of [
  ["electron", "ts", "node", "cjs"],
  ["preload", "ts", "node", "cjs"],
  ["renderer", "tsx", "browser", "iife"],
]) {
  await build({
    entryPoints: [join(root, `tests/fixtures/engine-monitor.${name}.${extension}`)],
    outfile: join(directory, `${name}.js`),
    bundle: true,
    platform,
    format,
    external: platform === "node" ? ["electron"] : [],
    tsconfig: join(root, "packages/ui/tsconfig.json"),
    logLevel: "error",
    define: {
      "process.env.NODE_ENV": '"production"',
      "import.meta.url": JSON.stringify(
        new URL(`../tests/fixtures/engine-monitor.${name}.${extension}`, import.meta.url).href,
      ),
    },
  });
}
const assetDirectory = join(root, "packages/desktop/out/renderer/assets");
const stylesheet = (await readdir(assetDirectory)).find(name => /^styles-.*\.css$/.test(name));
if (!stylesheet) throw new Error("Build desktop renderer styles before this acceptance run.");
const styleUrl = pathToFileURL(join(assetDirectory, stylesheet)).href;
await writeFile(
  join(directory, "index.html"),
  `<!doctype html><html lang="en" class="theme-orvlet-dark"><meta charset="utf-8"><title>Orvlet Engine monitor acceptance</title><link rel="stylesheet" href="${styleUrl}"><style>body{padding:24px}main{max-width:1080px;margin:auto}</style><body class="bg-background text-foreground"><div id="root"></div><script src="renderer.js"></script></html>`,
);
console.log(`Monitor acceptance directory: ${directory}`);
if (process.argv.includes("--build-only")) process.exit(0);
await new Promise((resolve, reject) => {
  const child = spawn(
    require("electron"),
    ["--use-mock-keychain", join(directory, "electron.js")],
    {
      detached: true,
      stdio: "inherit",
      env: {
        ...process.env,
        HOME: home,
        ORVLET_DESKTOP_HOME_DIR: home,
        ORVLET_MONITOR_FIXTURE_DIR: directory,
        ORVLET_MONITOR_FIXTURE_ENGINE: join(
          root,
          "packages/desktop/resources/orvlet-engine/orvlet-engine",
        ),
      },
    },
  );
  const kill = () => {
    if (child.pid)
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
  };
  let settled = false;
  const finish = (error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    process.off("exit", kill);
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
    kill();
    if (error) reject(error);
    else resolve();
  };
  const interrupted = () => finish(new Error("Electron fixture interrupted"));
  const timer = setTimeout(
    () => finish(new Error("Electron fixture exceeded 180 seconds")),
    180_000,
  );
  process.once("exit", kill);
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  child.once("error", finish);
  child.once("exit", (code, signal) => {
    finish(code === 0 ? undefined : new Error(`Electron fixture exited ${code ?? signal}`));
  });
});
console.log(`Monitor receipt: ${join(directory, "receipt.json")}`);
