// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2872: the FPGA mini-console is synthesized with Yosys and simulated
// for 3 frames in Verilator, purely on CPU. Skipped when either tool is
// not installed. Run with:
// pnpm exec tsx --test packages/services/test/gameEngineExtendedTargets.row2872.test.ts
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildAndVerifyFpgaConsole } from "../src/game-engine/gameEngineExtendedTargets.js";

function toolOnPath(command: string): boolean {
  return spawnSync("which", [command], { encoding: "utf8" }).status === 0;
}

test("FPGA mini-console synthesizes in Yosys and simulates 3 differing frames in Verilator", { timeout: 180_000 }, async (t) => {
  if (!toolOnPath("yosys") || !toolOnPath("verilator")) {
    t.skip("yosys and verilator are required for the row 2872 FPGA receipt");
    return;
  }
  const outDir = await mkdtemp(join(tmpdir(), "orvlet-fpga-2872-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const report = await buildAndVerifyFpgaConsole(outDir);
  assert.equal(report.topModule, "orvlet_mini_console");
  assert.equal(report.width, 160);
  assert.equal(report.height, 120);
  assert.equal(report.frames, 3);
  assert.equal(report.fps, 60);
  assert.equal(report.variedPixels, true);
  assert.equal(report.framesDiffer, true);
  assert.ok(report.audioEdges > 0, "simulation must produce audio edges");
  assert.equal(report.frameHashes.length, 3);
  assert.equal(new Set(report.frameHashes).size, 3, "each frame must hash differently");
  assert.ok(report.yosysCells > 0, "Yosys synthesis must produce cells");
  assert.ok(report.yosysLut4 > 0, "Yosys synthesis must produce LUT4 cells");
});
