// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Deterministic tests for the logit noise-floor gate (ledger row 2154,
// specs/engine-logit-noise-floor-row-2154.md): floor arithmetic at 2x, the reorder gate's decision
// stability, incomparable dumps, top-k boundary membership and greedy divergence.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DUMP_SCHEMA,
  PROMPT_SET_ID,
  compareDumps,
  measureFloor,
  promptSetSha256,
} from "../scripts/lib/logit-noise-floor.mjs";

const PROMPT_SHA = promptSetSha256();
const ALTERNATIVES = [
  { token: " a", logprob: -0.5 },
  { token: " b", logprob: -1.25 },
  { token: " c", logprob: -2.0 },
];

function withBytes(entry) {
  return { ...entry, bytes: [...Buffer.from(entry.token)] };
}

function position(chosen, alternatives = ALTERNATIVES) {
  return {
    token: chosen.token,
    bytes: withBytes(chosen).bytes,
    logprob: chosen.logprob,
    top: alternatives.map(withBytes),
  };
}

function model(overrides = {}) {
  return {
    name: "fixture-0.6b",
    id: "library/fixture/fixture-0.6b",
    format: "mlx",
    quantization: "4bit",
    sizeBytes: 350_000_000,
    modelSha256: "model-fixture",
    configSha256: "config-fixture",
    prefill: [
      {
        prompt: "python-add",
        positions: [null, position({ token: " def", logprob: -1.0 }), position({ token: " return", logprob: -1.5 })],
      },
    ],
    decode: [
      {
        prompt: "python-add",
        tokens: [" x", " y", " z"],
        logprobs: [-0.25, -0.5, -0.75],
        top: [
          [{ token: " x", logprob: -0.25 }, { token: " y", logprob: -2.25 }],
          [{ token: " y", logprob: -0.5 }, { token: " x", logprob: -2.5 }],
          [{ token: " z", logprob: -0.75 }, { token: " w", logprob: -2.75 }],
        ],
        fingerprint: "fingerprint",
        finishReason: "length",
      },
    ],
    ...overrides,
  };
}

function dump(overrides = {}) {
  return {
    schema: DUMP_SCHEMA,
    createdAt: "2026-10-30T00:00:00.000Z",
    engine: { sha256: "engine-a", sizeBytes: 102_256_608, identity: null },
    machine: { model: "Mac17,6", chip: "Apple M5 Max", memoryBytes: 137_438_953_472, osVersion: "27.2" },
    promptSet: { id: PROMPT_SET_ID, sha256: PROMPT_SHA },
    settings: { top: 20, decodeTokens: 8, temperature: 0, contextTokens: 4096 },
    limits: "test fixture",
    models: [model()],
    ...overrides,
  };
}

function floorsFor(modelFloor, reorderFloor = null) {
  return {
    schema: "orvlet.logit-floors/1",
    measuredAt: "2026-10-30T00:00:00.000Z",
    machine: { model: "Mac17,6" },
    engine: { sha256: "engine-a" },
    promptSet: { id: PROMPT_SET_ID, sha256: PROMPT_SHA },
    settings: { top: 20, decodeTokens: 8 },
    repeats: 2,
    models: [{ name: "fixture-0.6b", modelSha256: "model-fixture", floor: modelFloor, reorderFloor }],
    problems: [],
  };
}

/** The same dump with a delta on one alternative and one decode logprob. */
function shifted(delta, { alternatives = true, decode = true } = {}) {
  const copy = structuredClone(dump());
  const fixture = copy.models[0];
  if (alternatives) {
    fixture.prefill[0].positions[1].top[0].logprob += delta;
    fixture.prefill[0].positions[2].top[0].logprob += delta;
  }
  if (decode) fixture.decode[0].logprobs[1] += delta;
  return copy;
}

test("identical dumps pass at a zero floor and report the comparison count", () => {
  const report = compareDumps({ baseline: dump(), candidate: dump(), floors: floorsFor(0) });
  assert.equal(report.verdict, "pass");
  assert.equal(report.models[0].floor, 0);
  assert.equal(report.models[0].threshold, 0);
  assert.equal(report.models[0].maxDelta, 0);
  assert.ok(report.models[0].comparisons > 0);
});

test("a zero floor fails any changed logit and passes a byte-identical copy", () => {
  assert.equal(compareDumps({ baseline: dump(), candidate: shifted(1e-9), floors: floorsFor(0) }).verdict, "fail");
  assert.equal(compareDumps({ baseline: dump(), candidate: shifted(0), floors: floorsFor(0) }).verdict, "pass");
});

test("the change gate passes exactly twice the floor and fails one step beyond it", () => {
  assert.equal(compareDumps({ baseline: dump(), candidate: shifted(0.5), floors: floorsFor(0.25) }).verdict, "pass");
  const beyond = compareDumps({ baseline: dump(), candidate: shifted(0.5000001), floors: floorsFor(0.25) });
  assert.equal(beyond.verdict, "fail");
  assert.equal(beyond.models[0].threshold, 0.5);
  assert.ok(beyond.models[0].maxDelta > 0.5);
});

test("a model without a measured floor is refused, never compared against an assumed zero", () => {
  const report = compareDumps({ baseline: dump(), candidate: dump(), floors: floorsFor(0.25) });
  const noFloor = compareDumps({
    baseline: dump(),
    candidate: dump(),
    floors: { ...floorsFor(0.25), models: [] },
  });
  assert.equal(report.verdict, "pass");
  assert.equal(noFloor.verdict, "incomparable");
  assert.match(noFloor.models[0].reason, /no measured noise floor/u);
});

test("a different prompt set, settings or model files makes the dumps incomparable", () => {
  const otherPrompt = dump({ promptSet: { id: PROMPT_SET_ID, sha256: "different" } });
  assert.equal(compareDumps({ baseline: dump(), candidate: otherPrompt, floors: floorsFor(0) }).verdict, "incomparable");
  const otherSettings = dump({ settings: { top: 10, decodeTokens: 8, temperature: 0, contextTokens: 4096 } });
  assert.equal(compareDumps({ baseline: dump(), candidate: otherSettings, floors: floorsFor(0) }).verdict, "incomparable");
  const otherModel = dump({ models: [model({ modelSha256: "model-other" })] });
  assert.equal(compareDumps({ baseline: dump(), candidate: otherModel, floors: floorsFor(0) }).verdict, "incomparable");
});

test("a floor measured on another Mac is refused", () => {
  const floors = { ...floorsFor(0.25), machine: { model: "Mac16,1" } };
  const report = compareDumps({ baseline: dump(), candidate: dump(), floors });
  assert.equal(report.verdict, "incomparable");
  assert.match(report.reasons.join(" "), /Mac16,1/u);
});

test("the reorder gate fails a rank inversion of alternatives outside the noise, the change gate allows it", () => {
  // Baseline: " a" -0.5 above " b" -1.25 (gap 0.75, above the 0.25 floor). Moving both by 0.4 stays
  // inside 2 x 0.25 = 0.5 but crosses them, so only the reorder gate refuses the change.
  const candidate = structuredClone(dump());
  const [first, second] = candidate.models[0].prefill[0].positions[1].top;
  first.logprob -= 0.4;
  second.logprob += 0.4;
  const change = compareDumps({ baseline: dump(), candidate, floors: floorsFor(0.25) });
  assert.equal(change.verdict, "pass");
  const reorder = compareDumps({ baseline: dump(), candidate, floors: floorsFor(0.25), mode: "reorder" });
  assert.equal(reorder.verdict, "fail");
  assert.equal(reorder.models[0].violations[0].kind, "rank-inversion");
  assert.match(reorder.models[0].violations[0].detail, /swapped order/u);
});

function tiedDump(swapped) {
  const alternatives = [
    { token: " a", logprob: swapped ? -0.6 : -0.5 },
    { token: " b", logprob: swapped ? -0.5 : -0.6 },
    { token: " c", logprob: -2.0 },
  ];
  const fixture = dump();
  fixture.models[0].prefill[0].positions[1] = position({ token: " def", logprob: -1.0 }, alternatives);
  return fixture;
}

test("the reorder gate allows a tie inversion inside the floor and records it as a note", () => {
  const reorder = compareDumps({ baseline: tiedDump(false), candidate: tiedDump(true), floors: floorsFor(0.25), mode: "reorder" });
  assert.equal(reorder.verdict, "pass");
  assert.match(reorder.models[0].notes.join(" "), /tie inversion within the 0.25 floor/u);
});

test("a tie inversion is judged against the floor, so a 0 floor fails any reorder", () => {
  const report = compareDumps({ baseline: tiedDump(false), candidate: tiedDump(true), floors: floorsFor(0), mode: "reorder" });
  assert.equal(report.verdict, "fail");
  assert.ok(report.models[0].violations.some((violation) => violation.kind === "rank-inversion"));
});

test("a greedy decode divergence fails both gates and stops comparing that prompt", () => {
  const candidate = structuredClone(dump());
  candidate.models[0].decode[0].tokens[1] = " q";
  candidate.models[0].decode[0].top[1] = [{ token: " q", logprob: -0.5 }];
  const change = compareDumps({ baseline: dump(), candidate, floors: floorsFor(0.25) });
  assert.equal(change.verdict, "fail");
  assert.equal(change.models[0].violations[0].kind, "sequence-diverged");
  const reorder = compareDumps({ baseline: dump(), candidate, floors: floorsFor(0.25), mode: "reorder" });
  assert.equal(reorder.verdict, "fail");
});

test("a top-20 membership change is a violation unless it is explained by the k-th boundary", () => {
  const dropped = structuredClone(dump());
  dropped.models[0].prefill[0].positions[1].top = dropped.models[0].prefill[0].positions[1].top.slice(1);
  const violation = compareDumps({ baseline: dump(), candidate: dropped, floors: floorsFor(0.25) });
  assert.equal(violation.verdict, "fail");
  assert.equal(violation.models[0].violations[0].kind, "top-k-membership");

  // " c" (-2.0) leaves the top-k because a new alternative at -1.9 takes the last place: within the
  // 0.5 bound the two lists can differ at the k-th boundary, and that is reported as a note, not a
  // violation.
  const boundary = structuredClone(dump());
  boundary.models[0].prefill[0].positions[1].top = [
    withBytes({ token: " a", logprob: -0.5 }),
    withBytes({ token: " b", logprob: -1.25 }),
    withBytes({ token: " e", logprob: -1.9 }),
  ];
  const allowed = compareDumps({ baseline: dump(), candidate: boundary, floors: floorsFor(0.25) });
  assert.equal(allowed.verdict, "pass");
});

test("measuring a floor takes the largest absolute difference across two runs", () => {
  const floor = measureFloor({ runs: [dump(), shifted(0.125)] });
  assert.equal(floor.schema, "orvlet.logit-floors/1");
  assert.equal(floor.models[0].floor, 0.125);
  assert.equal(floor.models[0].diverged, false);
  assert.equal(floor.repeats, 2);
  const zero = measureFloor({ runs: [dump(), dump()] });
  assert.equal(zero.models[0].floor, 0);
});

test("a diverged run is reported rather than hidden in the floor", () => {
  const candidate = structuredClone(dump());
  candidate.models[0].decode[0].tokens[0] = " q";
  const floor = measureFloor({ runs: [dump(), candidate] });
  assert.equal(floor.models[0].diverged, true);
  assert.match(floor.problems.join(" "), /diverged/u);
});
