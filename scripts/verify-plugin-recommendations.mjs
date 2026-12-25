import { spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "orvlet-plugin-recommendations-"));
const home = join(directory, "home");
await mkdir(home, { recursive: true });
for (const [name, extension, platform, format] of [
  ["electron", "ts", "node", "cjs"],
  ["preload", "ts", "node", "cjs"],
  ["renderer", "tsx", "browser", "iife"],
]) {
  await build({
    entryPoints: [join(root, `tests/fixtures/plugin-recommendations.${name}.${extension}`)],
    outfile: join(directory, `${name}.js`),
    bundle: true,
    platform,
    format,
    external:
      platform === "node"
        ? ["electron", "better-sqlite3", "node-pty", "@parcel/watcher", "playwright-core"]
        : [],
    tsconfig: join(root, "packages/ui/tsconfig.json"),
    logLevel: "error",
    loader: { ".png": "dataurl", ".svg": "dataurl", ".woff2": "dataurl" },
    define: {
      "process.env.NODE_ENV": '"production"',
      "import.meta.url": JSON.stringify(
        new URL(`../tests/fixtures/plugin-recommendations.${name}.${extension}`, import.meta.url)
          .href,
      ),
    },
  });
}
await writeFile(
  join(directory, "index.html"),
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'"><title>Orvlet plugin recommendations acceptance</title><style>body{font:14px system-ui;background:#15191d;color:#edf3f6;margin:24px}main{max-width:1040px;margin:auto}button{padding:7px;margin:4px;border:1px solid #718590;border-radius:6px;color:inherit;background:#29343b;cursor:pointer}button:disabled{opacity:.45}textarea{display:block;box-sizing:border-box;width:100%;min-height:70px;background:#101418;color:#eaf4f9;font:inherit;padding:10px}section,article{padding:10px;border:1px solid #54656f;margin:10px 0}svg{width:16px;height:16px}img{max-width:100px}h1{font-size:22px}h2{font-size:18px}h3{font-size:16px}p{margin:6px 0}[role=dialog]{position:fixed;inset:4%;padding:24px;background:#1c242a;overflow:auto;border:1px solid #819aa7}</style><div id="root"></div><script src="renderer.js"></script></html>`,
);
console.log(`Plugin recommendations acceptance directory: ${directory}`);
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
        NODE_PATH: join(root, "node_modules"),
        HOME: home,
        USERPROFILE: home,
        ORVLET_DATA_BASE_DIR: home,
        ORVLET_STORAGE_DIR: join(home, ".orvlet"),
        ORVLET_DESKTOP_HOME_DIR: home,
        ORVLET_PLUGIN_FIXTURE_DIR: directory,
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
  const timer = setTimeout(kill, 70_000);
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
console.log(`Plugin recommendations receipt: ${join(directory, "receipt.json")}`);
