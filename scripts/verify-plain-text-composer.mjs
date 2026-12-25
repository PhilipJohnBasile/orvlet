import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "orvlet-plain-composer-"));
const home = join(directory, "home");
await mkdir(home, { recursive: true });
for (const [name, extension, platform, format] of [
  ["electron", "ts", "node", "cjs"],
  ["preload", "ts", "node", "cjs"],
  ["renderer", "tsx", "browser", "iife"],
]) {
  await build({
    entryPoints: [join(root, `tests/fixtures/plain-text-composer.${name}.${extension}`)],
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
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'"><title>Orvlet plain-text composer acceptance</title><style>body{font:14px system-ui;background:#15191d;color:#edf3f6;margin:24px}[contenteditable]{min-height:100px;white-space:pre-wrap;padding:12px;border:1px solid #718590;margin-top:20px}.prompt-mention{background:#30434e;color:#9cd9ff}.prompt-mention::before{content:"↗ ";} .columns{display:grid;grid-template-columns:350px 1fr;gap:30px}button{padding:6px;margin:3px;border:1px solid #718590;border-radius:6px;color:inherit;background:#29343b;cursor:pointer}button:disabled{opacity:.45}input,textarea{background:#101418;color:#eaf4f9;font:inherit;padding:8px}section,aside{padding:12px;border:1px solid #54656f}svg{width:16px;height:16px}h1{font-size:22px}h2{font-size:16px}li,[data-grouped-task-key]{padding:6px;border-bottom:1px solid #425461}ul{padding:0;list-style:none}[aria-current=page]{background:#244a42}.sr-only,[hidden]{display:none!important}output{display:block;margin:12px}textarea{display:block}table{width:100%}</style><div id="root"></div><script src="renderer.js"></script></html>`,
);
console.log(`Plain composer acceptance directory: ${directory}`);
if (process.argv.includes("--build-only")) process.exit(0);
for (const phase of ["initial", "restart"]) {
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
          ORVLET_PLAIN_COMPOSER_FIXTURE_DIR: directory,
          ORVLET_PLAIN_COMPOSER_PHASE: phase,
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
}
const receipt = JSON.parse(await readFile(join(directory, "receipt.json"), "utf8"));
const restart = JSON.parse(await readFile(join(directory, "restart-receipt.json"), "utf8"));
if (!receipt.passed || !restart.passed || receipt.pid === restart.pid)
  throw new Error("Separate process restart was not verified");
receipt.restart = restart;
receipt.assertions.push(
  "Separate Electron process and fresh settings service recover the saved mode and canonical legacy draft",
);
await writeFile(join(directory, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n");
console.log(`Plain composer receipt: ${join(directory, "receipt.json")}`);
