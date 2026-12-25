import { spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "orvlet-shell-environment-set-"));
const home = join(directory, "home");
await mkdir(home, { recursive: true });
for (const [name, extension, platform, format] of [
  ["electron", "ts", "node", "cjs"],
  ["preload", "ts", "node", "cjs"],
  ["renderer", "tsx", "browser", "iife"],
]) {
  await build({
    entryPoints: [
      join(
        root,
        `tests/fixtures/${name === "preload" ? "task-policy-controls" : "shell-environment-set"}.${name}.${extension}`,
      ),
    ],
    outfile: join(directory, `${name}.js`),
    bundle: true,
    platform,
    format,
    external:
      platform === "node" ? ["electron", "better-sqlite3", "node-pty", "@parcel/watcher"] : [],
    tsconfig: join(root, "packages/ui/tsconfig.json"),
    logLevel: "error",
    loader: { ".png": "dataurl", ".svg": "dataurl", ".woff2": "dataurl" },
    define: { "process.env.NODE_ENV": '"production"' },
  });
}
await writeFile(
  join(directory, "index.html"),
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'"><title>Orvlet task policy controls acceptance</title><style>body{font:14px system-ui;background:#15191d;color:#edf3f6;margin:24px}main{max-width:1100px;margin:auto}[role=dialog]{position:fixed;inset:10%;background:#18232b;padding:28px;overflow:auto;border:2px solid #889} [role=menu],[role=listbox]{background:#21303a;padding:12px;border:1px solid #abc} [role=menuitemradio],[role=menuitemcheckbox],[role=option]{padding:10px;cursor:pointer} section{margin:12px 0}button{padding:6px;margin:3px;border:1px solid #718590;border-radius:6px;color:inherit;background:#29343b;cursor:pointer}button:disabled{opacity:.45}input,textarea{background:#101418;color:#eaf4f9;font:inherit;padding:8px}section,aside{padding:12px;border:1px solid #54656f}svg{width:16px;height:16px}h1{font-size:22px}h2{font-size:16px}li,[data-grouped-task-key]{padding:6px;border-bottom:1px solid #425461}ul{padding:0;list-style:none}[aria-current=page]{background:#244a42}.sr-only,[hidden]{display:none!important}output{display:block;margin:12px}textarea{display:block}table{width:100%}</style><div id="root"></div><script src="renderer.js"></script></html>`,
);
console.log(`Shell environment set acceptance directory: ${directory}`);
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
        ORVLET_POLICY_FIXTURE_DIR: directory,
        ORVLET_FIXTURE_NODE: process.execPath,
        ORVLET_FIXTURE_REPO: root,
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
  const timer = setTimeout(kill, 100_000);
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
console.log(`Shell environment set receipt: ${join(directory, "receipt.json")}`);
