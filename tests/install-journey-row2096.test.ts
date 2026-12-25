// Run with: pnpm exec tsx --test tests/install-journey-row2096.test.ts
// specs/manual-in-app-updates.md ("Install and restart journey", row 2096): journey steps, bounded log,
// and the install result that survives a relaunch and is reported once.
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MAX_INSTALL_LOG_LINES,
  appendLog,
  beginStep,
  createInstallResultStore,
  failStep,
  finishStep,
  journeyResult,
  startInstallJourney,
} from "../packages/desktop/src/main/updates/installJourney.ts";

test("a journey is not dismissable while running, becomes dismissable on failure and reports the failed step", () => {
  let journey = startInstallJourney("1.0.0", "2.0.0");
  assert.equal(journey.dismissable, false);
  journey = finishStep(beginStep(journey, "verify"), "verify");
  assert.equal(journeyResult(journey, "t"), null);
  journey = failStep(beginStep(journey, "prepare"), "prepare", "disk full");
  assert.equal(journey.dismissable, true);
  assert.deepEqual(journeyResult(journey, "t"), { status: "failed", fromVersion: "1.0.0", toVersion: "2.0.0", step: "prepare", cause: "disk full", finishedAt: "t" });
});

test("success is recorded once all steps before relaunch are done; the log is bounded", () => {
  let journey = startInstallJourney("1.0.0", "2.0.0");
  for (const step of ["verify", "prepare", "replace"] as const) journey = finishStep(beginStep(journey, step), step);
  assert.equal(journeyResult(journey, "t")?.status, "success");
  for (let i = 0; i < MAX_INSTALL_LOG_LINES + 20; i += 1) journey = appendLog(journey, "x".repeat(900));
  assert.equal(journey.log.length, MAX_INSTALL_LOG_LINES);
  assert.equal(journey.log[0]?.length, 500);
});

test("the result survives a relaunch, is consumed once, and corrupt files are dropped", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-install-journey-"));
  try {
    const file = join(dir, "state", "install-result.json");
    const store = createInstallResultStore(file);
    assert.equal(await store.consume(), null);
    await store.save({ status: "success", fromVersion: "1.0.0", toVersion: "2.0.0", finishedAt: "t" });
    const relaunched = createInstallResultStore(file);
    assert.deepEqual(await relaunched.consume(), { status: "success", fromVersion: "1.0.0", toVersion: "2.0.0", finishedAt: "t" });
    assert.equal(await relaunched.consume(), null, "reported once");
    await assert.rejects(stat(file));

    await writeFile(file, "{not json");
    assert.equal(await relaunched.consume(), null);
    await writeFile(file, JSON.stringify({ status: "failed", fromVersion: "1", toVersion: "2", finishedAt: "t", step: "nope", cause: "x" }));
    assert.equal(await relaunched.consume(), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
