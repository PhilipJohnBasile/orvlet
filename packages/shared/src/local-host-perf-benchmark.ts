// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU metric math for the Local Host performance benchmark (row 3300,
// specs/local-host-perf-benchmark.md). This module owns only the arithmetic:
// A/A noise floors, regression flagging, and soak drift. It performs no I/O,
// spawns no process, and never touches a live daemon; the runner that collects
// samples and writes benchmark.json is a separate, owner-gated slice.

/** Increases over both this fraction and the measured noise floor are flagged. */
export const REGRESSION_THRESHOLD_FRACTION = 0.1;

/** A soak drift comparison needs at least this many samples in each half. */
export const MIN_SOAK_SAMPLES_PER_HALF = 2;

export interface PairedSample {
  readonly baseline: number;
  readonly candidate: number;
}

export interface SoakSample {
  readonly rssBytes: number;
  readonly eventLoopP95Ms: number;
}

export interface SoakDrift {
  readonly firstHalfCount: number;
  readonly secondHalfCount: number;
  readonly rssBytesFirstHalfMean: number;
  readonly rssBytesSecondHalfMean: number;
  readonly rssBytesDelta: number;
  readonly rssBytesFractionalDelta: number;
  readonly eventLoopP95FirstHalfMean: number;
  readonly eventLoopP95SecondHalfMean: number;
  readonly eventLoopP95Delta: number;
  readonly eventLoopP95FractionalDelta: number;
}

function requireFiniteNonNegative(value: number, name: string): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a finite, non-negative number`);
  }
}

function fractionalChange(baseline: number, candidate: number): number {
  if (baseline === 0) return candidate === 0 ? 0 : Number.POSITIVE_INFINITY;
  return (candidate - baseline) / baseline;
}

function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * The A/A noise floor: the largest paired absolute fractional change between
 * two runs of the same configuration. A zero baseline with a non-zero
 * candidate is an unbounded change, so the floor is Infinity.
 */
export function computeAaNoiseFloor(pairs: readonly PairedSample[]): number {
  if (!Array.isArray(pairs) || pairs.length === 0) {
    throw new TypeError("pairs must be a non-empty array");
  }
  let floor = 0;
  for (const pair of pairs) {
    requireFiniteNonNegative(pair.baseline, "pair.baseline");
    requireFiniteNonNegative(pair.candidate, "pair.candidate");
    floor = Math.max(floor, Math.abs(fractionalChange(pair.baseline, pair.candidate)));
  }
  return floor;
}

/**
 * Flag a candidate as a regression only when its increase exceeds both the
 * ten-percent threshold and the measured A/A noise floor. Decreases and
 * increases within either bound are not flagged.
 */
export function isRegression(
  baseline: number,
  candidate: number,
  noiseFloor: number,
): boolean {
  requireFiniteNonNegative(baseline, "baseline");
  requireFiniteNonNegative(candidate, "candidate");
  requireFiniteNonNegative(noiseFloor, "noiseFloor");
  if (candidate <= baseline) return false;
  if (baseline === 0) return true;
  const increase = fractionalChange(baseline, candidate);
  return increase > REGRESSION_THRESHOLD_FRACTION && increase > noiseFloor;
}

/**
 * Compare first-half versus second-half means of RSS bytes and event-loop
 * p95 latency for a soak run. Returns null when there are too few samples
 * to split into two halves of at least MIN_SOAK_SAMPLES_PER_HALF.
 */
export function computeSoakDrift(samples: readonly SoakSample[]): SoakDrift | null {
  if (!Array.isArray(samples)) throw new TypeError("samples must be an array");
  for (const sample of samples) {
    requireFiniteNonNegative(sample.rssBytes, "sample.rssBytes");
    requireFiniteNonNegative(sample.eventLoopP95Ms, "sample.eventLoopP95Ms");
  }
  if (samples.length < MIN_SOAK_SAMPLES_PER_HALF * 2) return null;
  const split = Math.floor(samples.length / 2);
  const first = samples.slice(0, split);
  const second = samples.slice(split);
  const rssFirst = mean(first.map((s) => s.rssBytes));
  const rssSecond = mean(second.map((s) => s.rssBytes));
  const p95First = mean(first.map((s) => s.eventLoopP95Ms));
  const p95Second = mean(second.map((s) => s.eventLoopP95Ms));
  return {
    firstHalfCount: first.length,
    secondHalfCount: second.length,
    rssBytesFirstHalfMean: rssFirst,
    rssBytesSecondHalfMean: rssSecond,
    rssBytesDelta: rssSecond - rssFirst,
    rssBytesFractionalDelta: fractionalChange(rssFirst, rssSecond),
    eventLoopP95FirstHalfMean: p95First,
    eventLoopP95SecondHalfMean: p95Second,
    eventLoopP95Delta: p95Second - p95First,
    eventLoopP95FractionalDelta: fractionalChange(p95First, p95Second),
  };
}
