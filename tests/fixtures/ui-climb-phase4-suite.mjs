// Clean-pro climb phase 4 evidence in ONE queue request (SCARS 33: one request per worktree): the extended council
// tour and the device pane fixture, light and dark, one after another. Each writes into <out>/<theme>/<name>; the suite
// exits 1 when any fixture failed but always runs all of them. No simulator is booted (fake simctl, see fake-simctl.mjs).
// Run via the fixture queue: node scripts/run-fixture-queue.mjs submit --fixture tests/fixtures/ui-climb-phase4-suite.mjs --out <dir>
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const out = process.env.ORVLET_TEST_OUT_DIR ?? "ui-climb-phase4-out";
const only = process.env.SUITE_ONLY;
const fixtures = [
  ["tour", "tests/fixtures/ui-council-tour.mjs"],
  ["device", "tests/fixtures/ui-climb-device-pane.mjs"],
].filter(([name]) => !only || name === only);
const results = [];
await mkdir(out, { recursive: true });
for (const theme of ["light", "dark"]) {
  for (const [name, file] of fixtures) {
    const directory = join(out, theme, name);
    await mkdir(directory, { recursive: true });
    const started = Date.now();
    const code = await new Promise((resolve) => {
      const child = spawn("node", ["--import", "tsx", file], { env: { ...process.env, ORVLET_TEST_OUT_DIR: directory, ORVLET_TEST_THEME: theme }, stdio: "inherit" });
      child.on("close", (exitCode) => resolve(exitCode ?? 1));
    });
    results.push({ theme, name, file, exitCode: code, seconds: Math.round((Date.now() - started) / 1000) });
    console.log(`[ui-climb-phase4] ${theme}/${name} exit ${code}`);
    await writeFile(join(out, "suite.json"), JSON.stringify({ results }, null, 2));
  }
}
process.exit(results.every((entry) => entry.exitCode === 0) ? 0 : 1);
