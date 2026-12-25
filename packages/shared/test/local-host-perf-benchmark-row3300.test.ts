import assert from "node:assert/strict";
import test from "node:test";

import {
  REGRESSION_THRESHOLD_FRACTION,
  computeAaNoiseFloor,
  computeSoakDrift,
  isRegression,
} from "../src/local-host-perf-benchmark.js";

test("A/A noise floor is the largest paired absolute fractional change", () => {
  assert.equal(
    computeAaNoiseFloor([
      { baseline: 100, candidate: 102 },
      { baseline: 200, candidate: 190 },
      { baseline: 50, candidate: 50 },
    ]),
    0.05,
  );
  assert.equal(computeAaNoiseFloor([{ baseline: 100, candidate: 100 }]), 0);
  assert.equal(computeAaNoiseFloor([{ baseline: 0, candidate: 0 }]), 0);
  assert.equal(computeAaNoiseFloor([{ baseline: 0, candidate: 1 }]), Number.POSITIVE_INFINITY);
});

test("A/A noise floor rejects empty and invalid pairs", () => {
  assert.throws(() => computeAaNoiseFloor([]), TypeError);
  assert.throws(() => computeAaNoiseFloor([{ baseline: -1, candidate: 1 }]), TypeError);
  assert.throws(() => computeAaNoiseFloor([{ baseline: 1, candidate: Number.NaN }]), TypeError);
});

test("regression requires an increase over both ten percent and the noise floor", () => {
  assert.equal(REGRESSION_THRESHOLD_FRACTION, 0.1);
  // 12% increase over a 5% noise floor: flagged.
  assert.equal(isRegression(100, 112, 0.05), true);
  // 12% increase within a 15% noise floor: not flagged.
  assert.equal(isRegression(100, 112, 0.15), false);
  // 8% increase over a 5% noise floor: below the ten-percent bound.
  assert.equal(isRegression(100, 108, 0.05), false);
  // Exactly ten percent is not over the threshold.
  assert.equal(isRegression(100, 110, 0.05), false);
  // Decreases and equal values are never regressions.
  assert.equal(isRegression(100, 90, 0.05), false);
  assert.equal(isRegression(100, 100, 0.05), false);
  // Any positive candidate from a zero baseline is an unbounded increase.
  assert.equal(isRegression(0, 1, 0.05), true);
  assert.equal(isRegression(0, 0, 0.05), false);
});

test("soak drift compares first-half and second-half means", () => {
  const drift = computeSoakDrift([
    { rssBytes: 100, eventLoopP95Ms: 10 },
    { rssBytes: 200, eventLoopP95Ms: 20 },
    { rssBytes: 300, eventLoopP95Ms: 30 },
    { rssBytes: 400, eventLoopP95Ms: 40 },
  ]);
  assert.deepEqual(drift, {
    firstHalfCount: 2,
    secondHalfCount: 2,
    rssBytesFirstHalfMean: 150,
    rssBytesSecondHalfMean: 350,
    rssBytesDelta: 200,
    rssBytesFractionalDelta: 200 / 150,
    eventLoopP95FirstHalfMean: 15,
    eventLoopP95SecondHalfMean: 35,
    eventLoopP95Delta: 20,
    eventLoopP95FractionalDelta: 20 / 15,
  });
});

test("soak drift splits odd sample counts with the extra sample in the second half", () => {
  const drift = computeSoakDrift([
    { rssBytes: 10, eventLoopP95Ms: 1 },
    { rssBytes: 20, eventLoopP95Ms: 2 },
    { rssBytes: 30, eventLoopP95Ms: 3 },
    { rssBytes: 40, eventLoopP95Ms: 4 },
    { rssBytes: 50, eventLoopP95Ms: 5 },
  ]);
  assert.equal(drift?.firstHalfCount, 2);
  assert.equal(drift?.secondHalfCount, 3);
  assert.equal(drift?.rssBytesFirstHalfMean, 15);
  assert.equal(drift?.rssBytesSecondHalfMean, 40);
});

test("soak drift returns null below four samples and rejects invalid samples", () => {
  assert.equal(computeSoakDrift([]), null);
  assert.equal(
    computeSoakDrift([
      { rssBytes: 1, eventLoopP95Ms: 1 },
      { rssBytes: 2, eventLoopP95Ms: 2 },
      { rssBytes: 3, eventLoopP95Ms: 3 },
    ]),
    null,
  );
  assert.throws(
    () =>
      computeSoakDrift([
        { rssBytes: -1, eventLoopP95Ms: 1 },
        { rssBytes: 2, eventLoopP95Ms: 2 },
        { rssBytes: 3, eventLoopP95Ms: 3 },
        { rssBytes: 4, eventLoopP95Ms: 4 },
      ]),
    TypeError,
  );
});
