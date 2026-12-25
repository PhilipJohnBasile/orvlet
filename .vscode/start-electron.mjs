import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const workspaceRoot = resolve(import.meta.dirname, "..");
const desktopRoot = resolve(workspaceRoot, "packages/desktop");
const enableHostInspect = process.argv.includes("--host-inspect");

function resolveElectronExecutable() {
  if (process.platform === "darwin") {
    return resolve(
      workspaceRoot,
      "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
    );
  }
  if (process.platform === "win32") {
    return resolve(workspaceRoot, "node_modules/electron/dist/electron.exe");
  }
  return resolve(workspaceRoot, "node_modules/electron/dist/electron");
}

const electronExecutable = resolveElectronExecutable();

if (!existsSync(electronExecutable)) {
  console.error(`[orvlet-debug] Electron executable not found: ${electronExecutable}`);
  process.exit(1);
}

const child = spawn(electronExecutable, ["--inspect-brk=9231", "."], {
  cwd: desktopRoot,
  stdio: "inherit",
  env: {
    ...process.env,
    // When the debt starts renderer must go too localhost.
    // Otherwise even if Vite It is ready, Electron Because of the visit 127.0.0.1 Open the empty page with refusal.
    ELECTRON_RENDERER_URL: "http://localhost:5174",
    ...(enableHostInspect ? { ORVLET_DEBUG: "9230" } : {}),
  },
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (!child.killed) {
      child.kill(signal);
    }
  });
}

child.on("exit", (code, signal) => {
  if (signal != null) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
