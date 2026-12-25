// Run on macOS with lane.sh app restart-warning -- node tests/fixtures/desktop-restart-warning-test.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { build } from "esbuild";
import electron from "electron";

if (process.platform !== "darwin") throw new Error("This test needs macOS.");
const home = await mkdtemp(join(tmpdir(), "orvlet-sheet-"));
try {
  const outfile = join(home, "sheet.cjs");
  await mkdir(join(home, "tmp"));
  await build({
    entryPoints: [join(import.meta.dirname, "desktop-restart-warning.row3318.mjs")],
    bundle: true, platform: "node", format: "cjs", outfile, external: ["electron"],
  });
  const { stdout } = await promisify(execFile)(electron, [
    "--disable-gpu", "--disable-gpu-compositing", "--no-first-run", "--user-data-dir=" + join(home, "data"), outfile,
  ], {
    env: { HOME: home, TMPDIR: join(home, "tmp"), PATH: process.env.PATH, LANG: "en_US.UTF-8" },
    timeout: 25_000, killSignal: "SIGKILL",
  });
  const observations = stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(observations.map((row) => [row.initiallyHidden, row.initiallyMinimized]), [[true, false], [false, true]]);
  console.log(stdout.trim());
} finally {
  await rm(home, { recursive: true, force: true });
}
