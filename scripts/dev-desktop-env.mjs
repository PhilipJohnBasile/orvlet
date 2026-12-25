import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { resolveDevDesktopDataBaseDir } from "./dev-desktop-data-home.mjs";
import { withPinnedNodePath } from "./mise-toolchain-env.mjs";

const requestedEnv = process.argv[2]?.trim().toLowerCase() ?? "local";
const agentBytecode = process.argv.slice(3).includes("--agent-bytecode");
// --isolated-home (the mise `dev` task): keep an explicit ORVLET_DATA_BASE_DIR,
// otherwise default the dev data base to the OS temp directory so a
// harness-set HOME can never pull it into the checkout.
const isolatedHome = process.argv.slice(3).includes("--isolated-home");
if (requestedEnv !== "local") {
  console.error(
    "Usage: node scripts/dev-desktop-env.mjs <local> [--agent-bytecode] [--isolated-home]",
  );
  process.exit(1);
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pnpmCommand = "pnpm";

function run(command, args) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, {
      cwd: repoRoot,
      env: withPinnedNodePath(
        {
          ...process.env,
          ORVLET_ENV: "production",
          ORVLET_DESKTOP_AGENT_BYTECODE: agentBytecode ? "1" : "0",
          ...(isolatedHome
            ? { ORVLET_DATA_BASE_DIR: resolveDevDesktopDataBaseDir(process.env) }
            : {}),
        },
        process.execPath,
      ),
      stdio: "inherit",
    });

    child.on("error", rejectRun);
    child.on("exit", (code, signal) => {
      if (code === 0) {
        resolveRun();
        return;
      }
      rejectRun(
        new Error(
          signal
            ? `${command} exited with signal ${signal}`
            : `${command} exited with code ${code ?? "unknown"}`,
        ),
      );
    });
  });
}

try {
  // The public dev scripts delegate here instead of invoking the package's
  // `dev` lifecycle directly, so pnpm will not run `pre-dev` automatically.
  // Preserve its runtime-asset preparation and stale `out` cleanup explicitly
  // before rebuilding bundles or starting Electron.
  await run(pnpmCommand, ["--filter", "@orvlet/desktop", "pre-dev"]);
  await run(process.execPath, [resolve(repoRoot, "scripts/build-desktop-agent-cli.mjs")]);
  if (agentBytecode) {
    await run(process.execPath, [resolve(repoRoot, "scripts/build-desktop-agent-bytecode.mjs")]);
  }
  await run(pnpmCommand, ["--filter", "@orvlet/desktop", "dev:runtime"]);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
