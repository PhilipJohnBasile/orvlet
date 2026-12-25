// UI council round capture (specs/clean-pro-ui.md): runs the full-app tour twice, light then dark, one launch each,
// into $ROUND_OUT/light and $ROUND_OUT/dark. One fixture-queue request per worktree, so both themes live in one wrapper.
// Run through the fixture queue: node scripts/run-fixture-queue.mjs submit --fixture tests/fixtures/ui-council-round1.mjs --env ROUND_OUT=<dir>
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const out = process.env.ROUND_OUT;
if (!out) throw new Error("ROUND_OUT is required");
let failed = 0;
for (const theme of ["light", "dark"]) {
  const dir = join(out, theme);
  mkdirSync(dir, { recursive: true });
  const result = spawnSync(process.execPath, ["--import", "tsx", "tests/fixtures/ui-council-tour.mjs"], {
    stdio: "inherit",
    env: { ...process.env, ORVLET_TEST_THEME: theme, ORVLET_TEST_OUT_DIR: dir },
    timeout: 1_200_000,
  });
  if (result.status !== 0) failed += 1;
}
process.exit(failed === 0 ? 0 : 1);
