// Council round 2 shell evidence in one queue request (SCARS 33): the UI council tour and the phase 5 shell fixture, light then
// dark, one after another. Output: <out>/<theme>/tour and <out>/<theme>/shell. Always runs all four; exits 1 if any failed.
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const out = process.env.ORVLET_TEST_OUT_DIR ?? "r2-shell-out";
const runs = [];
for (const theme of ["light", "dark"]) {
  for (const [name, file] of [["shell", "tests/fixtures/ui-climb-phase5-shell.mjs"], ["tour", "tests/fixtures/ui-council-tour.mjs"]]) runs.push({ theme, name, file });
}
await mkdir(out, { recursive: true });
const results = [];
for (const { theme, name, file } of runs) {
  const directory = join(out, theme, name);
  await mkdir(directory, { recursive: true });
  const started = Date.now();
  const code = await new Promise((resolve) => {
    const child = spawn("node", ["--import", "tsx", file], { env: { ...process.env, ORVLET_TEST_OUT_DIR: directory, ORVLET_TEST_THEME: theme }, stdio: "inherit" });
    child.on("close", (exitCode) => resolve(exitCode ?? 1));
  });
  results.push({ theme, name, file, exitCode: code, seconds: Math.round((Date.now() - started) / 1000) });
  console.log(`[r2-shell-suite] ${theme}/${name} exit ${code}`);
  await writeFile(join(out, "suite.json"), JSON.stringify({ results }, null, 2));
}
process.exit(results.every((entry) => entry.exitCode === 0) ? 0 : 1);
