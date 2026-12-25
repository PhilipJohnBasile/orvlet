import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

// node-pty is rebuilt against Electron's ABI on install. node-pty publishes no Linux prebuild, so on
// Linux the rebuilt binary is also staged as prebuilds/linux-<arch>/pty.node: that is the path the
// desktop package keeps (node-pty/build is pruned) and node-pty loads it after build/Release.
function runElectronRebuild() {
  const rebuildMain = createRequire(import.meta.url).resolve("@electron/rebuild");
  const rebuildCli = join(dirname(rebuildMain), "cli.js");
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [rebuildCli, "-o", "node-pty"], {
      cwd: process.cwd(),
      stdio: "inherit",
    });

    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(
        new Error(
          `electron-rebuild failed with code ${code ?? "null"} and signal ${signal ?? "null"}`,
        ),
      );
    });
  });
}

/** Copies the Electron-ABI build to prebuilds/<platform>-<arch>; returns the staged path or null. */
export function stageLinuxNodePtyPrebuild({
  platform = process.platform,
  arch = process.arch,
  nodePtyRoot = dirname(createRequire(import.meta.url).resolve("node-pty/package.json")),
} = {}) {
  if (platform !== "linux") return null;
  const built = join(nodePtyRoot, "build", "Release", "pty.node");
  if (!existsSync(built)) throw new Error(`node-pty Electron build is missing: ${built}`);
  const targetDir = join(nodePtyRoot, "prebuilds", `${platform}-${arch}`);
  mkdirSync(targetDir, { recursive: true });
  const target = join(targetDir, "pty.node");
  copyFileSync(built, target);
  return target;
}

/** The desktop build is macOS-only, so a failed Electron-ABI rebuild on
 * Windows only blocks dependency installation for typecheck/lint/CLI work.
 * Tolerate it there (with a warning); fail everywhere else. */
export function shouldTolerateRebuildFailure(platform = process.platform) {
  return platform === "win32";
}

export async function main() {
  console.log("[node-pty] run electron-rebuild");
  try {
    await runElectronRebuild();
  } catch (error) {
    if (!shouldTolerateRebuildFailure()) throw error;
    console.warn(
      `[node-pty] electron-rebuild failed on Windows and was tolerated: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  const staged = stageLinuxNodePtyPrebuild();
  if (staged) console.log(`[node-pty] staged Linux prebuild ${staged}`);
}

const currentFilePath = fileURLToPath(import.meta.url);

if (process.argv[1] && currentFilePath === process.argv[1]) {
  await main();
}
