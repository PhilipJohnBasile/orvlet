// Signals only GPU helper PIDs obtained inside a disposable Electron instance; no global PID scan.
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "orvlet-gpu-crash-recovery-"));
const home = join(directory, "home");
await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
await mkdir(join(home, "chromium"), { recursive: true });
await writeFile(
  join(home, ".orvlet", "v2", "setting.json"),
  JSON.stringify({
    desktopChromiumHardwareAccelerationEnabled: true,
    gpuFixtureSentinel: "preserved",
  }),
);
const outfile = join(directory, "fixture.cjs");
await build({
  entryPoints: [join(root, "tests/fixtures/gpu-crash-recovery.electron.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["electron"],
  define: {
    "import.meta.url": JSON.stringify(
      new URL("../tests/fixtures/gpu-crash-recovery.electron.ts", import.meta.url).href,
    ),
  },
  logLevel: "error",
});
console.log(`GPU recovery fixture: ${directory}`);
const receipts = [];
for (const phase of ["crash", "disabled", "reenabled"]) {
  await new Promise((resolve, reject) => {
    const child = spawn(
      require("electron"),
      ["--use-mock-keychain", outfile, `--gpu-recovery-phase=${phase}`],
      {
        stdio: "inherit",
        detached: true,
        env: {
          ...process.env,
          HOME: home,
          ORVLET_DESKTOP_HOME_DIR: home,
          ORVLET_GPU_RECOVERY_FIXTURE_HOME: home,
        },
      },
    );
    let timedOut = false;
    let cleaned = false;
    const killOwnedGroup = () => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    };
    const watchdog = setTimeout(() => {
      timedOut = true;
      killOwnedGroup();
    }, 55_000);
    const interrupted = () => {
      cleanup();
      reject(new Error(`Electron ${phase} interrupted`));
    };
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(watchdog);
      process.off("exit", killOwnedGroup);
      process.off("SIGINT", interrupted);
      process.off("SIGTERM", interrupted);
      // The detached process group belongs only to this fixture, including Chromium helpers.
      killOwnedGroup();
    };
    process.once("exit", killOwnedGroup);
    process.once("SIGINT", interrupted);
    process.once("SIGTERM", interrupted);
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("exit", (code, signal) => {
      cleanup();
      if (code === 0 && !timedOut) resolve();
      else
        reject(
          new Error(`Electron ${phase} ${timedOut ? "timed out" : `exited ${code ?? signal}`}`),
        );
    });
  });
  receipts.push(JSON.parse(await readFile(join(home, `receipt-${phase}.json`), "utf8")));
}
await writeFile(join(directory, "receipt.json"), JSON.stringify({ home, receipts }, null, 2));
console.log(`GPU recovery receipt: ${join(directory, "receipt.json")}`);
