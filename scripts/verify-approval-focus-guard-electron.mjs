// Electron acceptance for the approval focus guard (specs/tool-approvals.md, "Keyboard arming after
// focus changes"). Builds tests/fixtures/approval-focus-guard.* and runs one isolated Electron
// instance with a scratch HOME and the mock keychain. Hold the shared Electron lock while running it.
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
const require = createRequire(import.meta.url);
const { build: viteBuild } = await import(require.resolve("vite"));
const root = fileURLToPath(new URL("../", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "orvlet-approval-focus-guard-"));
const home = join(directory, "home");
await mkdir(home, { recursive: true });
await build({
  entryPoints: [join(root, "tests/fixtures/approval-focus-guard.electron.ts")],
  outfile: join(directory, "electron.js"),
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["electron"],
  logLevel: "error",
});
await viteBuild({
  configFile: false,
  root,
  base: "./",
  logLevel: "warn",
  resolve: { alias: { "@": join(root, "packages/ui/src") } },
  define: { "process.env.NODE_ENV": '"production"' },
  build: {
    outDir: directory,
    emptyOutDir: false,
    minify: false,
    lib: { entry: join(root, "tests/fixtures/approval-focus-guard.renderer.tsx"), name: "ApprovalFocusGuardFixture", formats: ["iife"], fileName: () => "renderer.js" },
  },
});
await writeFile(
  join(directory, "index.html"),
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'"><title>Orvlet approval focus guard acceptance</title><style>body{font:14px system-ui;background:#15191d;color:#edf3f6;margin:24px}</style><div id="root"></div><script src="renderer.js"></script></html>`,
);
console.log(`Approval focus guard acceptance directory: ${directory}`);
if (process.argv.includes("--build-only")) process.exit(0);
await new Promise((resolve, reject) => {
  const child = spawn(require("electron"), ["--use-mock-keychain", join(directory, "electron.js")], {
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
      ORVLET_APPROVAL_FOCUS_FIXTURE_DIR: directory,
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
  const timer = setTimeout(kill, 90_000);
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
if (!receipt.passed) throw new Error("Approval focus guard acceptance did not pass");
console.log(`Approval focus guard receipt: ${join(directory, "receipt.json")}`);
