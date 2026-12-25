// Runs the real Main owner against isolated Electron webviews; never opens the user's profile.
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "orvlet-color-scheme-bundle-"));
const outfile = join(directory, "smoke.cjs");
await build({
  entryPoints: [join(root, "tests/fixtures/browser-color-scheme.electron.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["electron"],
  // Imported desktop helpers use createRequire(import.meta.url) to locate workspace dependencies.
  define: {
    "import.meta.url": JSON.stringify(
      new URL("../packages/desktop/src/main/browserView/browserGuestManager.ts", import.meta.url)
        .href,
    ),
  },
  logLevel: "error",
});
const child = spawn(require("electron"), [outfile], { stdio: "inherit" });
child.on("error", (error) => {
  console.error(error);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  if (signal) console.error(`Electron exited with signal ${signal}`);
  process.exitCode = code ?? 1;
});
