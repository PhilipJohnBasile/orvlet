// Runs native tracing with a temporary profile and writes local receipt/trace artifacts.
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "orvlet-performance-trace-bundle-"));
const outfile = join(directory, "smoke.cjs");
await build({
  entryPoints: [join(root, "tests/fixtures/performance-trace.electron.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["electron"],
  define: {
    "import.meta.url": JSON.stringify(
      new URL("../packages/desktop/src/main/desktopPerformanceTrace.ts", import.meta.url).href,
    ),
  },
  logLevel: "error",
});
const child = spawn(require("electron"), [outfile], { stdio: "inherit" });
const watchdog = setTimeout(() => {
  console.error("Terminating the isolated Electron fixture after its 35-second deadline.");
  child.kill("SIGKILL");
}, 35_000);
child.on("error", (error) => {
  console.error(error);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  clearTimeout(watchdog);
  if (signal) console.error(`Electron exited with signal ${signal}`);
  process.exitCode = code ?? 1;
});
