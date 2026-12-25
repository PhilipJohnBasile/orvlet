// Run with: pnpm exec tsx --test tests/domain-canon-packs.row2724.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { CANON_DOMAINS, CANON_PACKS, canonPrompt, enableCanon } from "../packages/shared/src/domain-canon-packs.ts";
import { filterTrainingData, requireAuditedGate } from "../packages/shared/src/specialist-factory.ts";

test("nine domains exist and each pack names its masters, terms and tasks", () => {
  assert.deepEqual([...CANON_DOMAINS], ["art", "design", "fullstack", "gamedev", "legacy", "music", "specialist", "science", "security"]);
  for (const domain of CANON_DOMAINS) {
    const pack = CANON_PACKS[domain];
    assert.ok(pack.masters.length >= 3 && pack.terms.length >= 8 && pack.tasks.length === 3, domain);
    for (const master of pack.masters) assert.ok(canonPrompt(pack).includes(master), `${domain}: ${master}`);
  }
});

test("every pack's gate passes its gold audit (false positives 0, false negatives 0) and is attachable", () => {
  for (const domain of CANON_DOMAINS) {
    const { gate } = enableCanon(domain);
    assert.equal(gate.audit.falsePositiveRate, 0, `${domain}: ${JSON.stringify(gate.audit.acceptedBad)}`);
    assert.equal(gate.audit.falseNegativeRate, 0, `${domain}: ${JSON.stringify(gate.audit.rejectedGood)}`);
    assert.doesNotThrow(() => requireAuditedGate(gate));
    assert.equal(filterTrainingData(gate, CANON_PACKS[domain].gold.bad.map((answer) => ({ answer }))).kept.length, 0);
  }
});
