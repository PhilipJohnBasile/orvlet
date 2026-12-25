// Quantization comparison matrix (specs/quantization-matrix-v153-row-1097.md): one disposable
// Electron instance, the real Main supervisor and request router and the rebuilt native Engine, with
// models already on disk.
// Usage: node scripts/verify-engine-quantization-matrix.mjs <model home whose .lmstudio/models holds
//   unsloth/Qwen3-0.6B-GGUF Qwen3-0.6B-{Q4_K_M,Q8_0,BF16}.gguf>
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "orvlet-engine-quantization-matrix-"));
const home = join(directory, "home");
await mkdir(home, { recursive: true });
for (const [name, extension, platform, format] of [
  ["electron", "ts", "node", "cjs"],
  ["preload", "ts", "node", "cjs"],
  ["renderer", "tsx", "browser", "iife"],
]) {
  await build({
    entryPoints: [join(root, `tests/fixtures/engine-quantization-matrix.${name}.${extension}`)],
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
        new URL(`../tests/fixtures/engine-quantization-matrix.${name}.${extension}`, import.meta.url).href,
      ),
    },
  });
}
await writeFile(
  join(directory, "index.html"),
  `<!doctype html><html lang="en"><meta charset="utf-8"><title>Orvlet quantization matrix acceptance</title><style>body{font:15px system-ui;background:#15191d;color:#edf3f6;margin:24px}main{max-width:1080px;margin:auto}button{padding:8px;margin:4px;border:1px solid #718590;border-radius:6px;color:inherit;background:#29343b;cursor:pointer}button:disabled{opacity:.45}li{padding:12px;border:1px solid #54656f;margin:10px 0}code{font:13px monospace}textarea{display:block;width:100%;min-height:140px;background:#101418;color:#eaf4f9}[role=dialog]{position:fixed;inset:4%;padding:24px;background:#1c242a;overflow:auto;border:1px solid #819aa7}[role=alert]{color:#ffb7ae}[data-slot=progress]{height:8px;width:100%;background:#2b353c;border-radius:4px;overflow:hidden;margin:8px 0}[data-slot=progress-indicator]{height:100%;background:#4aa3ff}.text-ui-sm{font-size:13px;color:#9fb1bb}</style><div id="root"></div><script src="renderer.js"></script></html>`,
);
const modelHome = process.argv.slice(2).find((value) => !value.startsWith("--"));
if (!modelHome) throw new Error("Pass the model home (its .lmstudio/models must hold the Qwen3-0.6B GGUF trio).");
console.log(`Quantization matrix acceptance directory: ${directory}`);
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
        ORVLET_QMATRIX_FIXTURE_DIR: directory,
        ORVLET_QMATRIX_MODEL_HOME: modelHome,
        ORVLET_QMATRIX_FIXTURE_ENGINE: join(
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
    () => finish(new Error("Electron fixture exceeded 30 minutes")),
    30 * 60_000,
  );
  process.once("exit", kill);
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  child.once("error", finish);
  child.once("exit", (code, signal) => {
    finish(code === 0 ? undefined : new Error(`Electron fixture exited ${code ?? signal}`));
  });
});
console.log(`Quantization matrix receipt: ${join(directory, "receipt.json")}`);
