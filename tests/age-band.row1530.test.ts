// Run with: pnpm exec tsx --test tests/age-band.row1530.test.ts
// Row 1530 (specs/age-band-row1530.md): optional self-declared age band — declare/correct/delete
// offline, restart persistence, the named unset gate state, and the always-visible status copy.
import assert from "node:assert/strict";
import { access, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  AGE_BAND_STATUS_COPY,
  EMPTY_AGE_BAND_FILE,
  ageBandFileSchema,
  ageBandView,
  declareAgeBand,
  deleteAgeBand,
  evaluateAgeSensitiveGate,
  parseAgeBandText,
} from "../packages/shared/src/age-band.ts";
import {
  ageBandPath,
  deleteAgeBandDeclaration,
  readAgeBandFile,
  writeAgeBandDeclaration,
} from "../packages/shared/src/age-band-node.ts";

const AT = "2026-10-18T10:00:00.000Z";

test("default off: the empty file is the named unset state, never an inferred band", () => {
  const view = ageBandView(EMPTY_AGE_BAND_FILE);
  assert.equal(view.state, "unset");
  assert.equal(view.bandLabel, "Not set");
  assert.equal(view.band, undefined);
  assert.equal(view.canDelete, false);
  const gate = evaluateAgeSensitiveGate(EMPTY_AGE_BAND_FILE, "18-or-over");
  assert.equal(gate.decision, "unset");
  assert.equal(gate.declaredBand, undefined);
  assert.ok(gate.reason.includes(AGE_BAND_STATUS_COPY));
});

test("only a self-declared band can exist; providers, documents and estimates are refused by schema", () => {
  assert.equal(
    ageBandFileSchema.safeParse({
      version: 1,
      declaration: { band: "18-or-over", declaredAt: AT, source: "identity-provider" },
    }).success,
    false,
  );
  assert.equal(
    ageBandFileSchema.safeParse({
      version: 1,
      declaration: { band: "adult", declaredAt: AT, source: "self-declared" },
    }).success,
    false,
  );
  assert.equal(
    ageBandFileSchema.safeParse({
      version: 1,
      declaration: { band: "16-17", declaredAt: AT, source: "self-declared", birthDate: "2009-01-01" },
    }).success,
    false,
    "no birth date or other personal data is stored",
  );
  assert.equal(parseAgeBandText("not json").ok, false);
});

test("declare, correct and delete are pure transitions; the view always shows the status copy", () => {
  const declared = declareAgeBand(EMPTY_AGE_BAND_FILE, "13-15", AT);
  let view = ageBandView(declared);
  assert.equal(view.state, "declared");
  assert.equal(view.bandLabel, "13 to 15");
  assert.equal(view.statusCopy, "self-declared, not verified");
  assert.ok(view.uncertaintyCopy.includes("coarse estimate"));
  assert.equal(view.canCorrect, true);
  assert.equal(view.canDelete, true);
  const corrected = declareAgeBand(declared, "18-or-over", AT);
  view = ageBandView(corrected);
  assert.equal(view.band, "18-or-over");
  const deleted = deleteAgeBand(corrected);
  assert.equal(ageBandView(deleted).state, "unset");
  assert.equal(evaluateAgeSensitiveGate(deleted, "18-or-over").decision, "unset", "deletion removes the gating effect");
});

test("the gate allows at and above the minimum band and blocks below it", () => {
  const file = declareAgeBand(EMPTY_AGE_BAND_FILE, "16-17", AT);
  assert.equal(evaluateAgeSensitiveGate(file, "16-17").decision, "allowed");
  assert.equal(evaluateAgeSensitiveGate(file, "13-15").decision, "allowed");
  const blocked = evaluateAgeSensitiveGate(file, "18-or-over");
  assert.equal(blocked.decision, "blocked");
  assert.ok(blocked.reason.includes(AGE_BAND_STATUS_COPY));
});

test("the node store persists across restart and deletion removes the file", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-age1530-"));
  assert.deepEqual(await readAgeBandFile(home), EMPTY_AGE_BAND_FILE, "missing file is unset");
  await writeAgeBandDeclaration("13-15", AT, home);
  const reread = await readAgeBandFile(home); // a fresh read is the restart path: no cache anywhere
  assert.equal(reread.declaration?.band, "13-15");
  assert.equal(reread.declaration?.source, "self-declared");
  await writeAgeBandDeclaration("18-or-over", AT, home); // correction
  assert.equal((await readAgeBandFile(home)).declaration?.band, "18-or-over");
  await deleteAgeBandDeclaration(home);
  assert.deepEqual(await readAgeBandFile(home), EMPTY_AGE_BAND_FILE);
  await assert.rejects(access(ageBandPath(home)), "deletion removes the stored value itself");
});
