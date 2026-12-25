// Run with: pnpm exec tsx --test packages/shared/test/speed-quality-frontier.row2926.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  REQUIRED_COMPETITOR_ENGINES,
  computeParetoFrontier,
  engineDisplayName,
  evaluateFamilyStanding,
  frontierDominates,
  isOrvletVariant,
  normalizeEngineId,
  speedQualityFrontier,
  summarizeFrontierSnapshot,
  validateFrontierSnapshot,
  type FrontierPoint,
  type FrontierSnapshot,
} from "../src/speed-quality-frontier.js";
import { standing as jsStanding } from "../../../scripts/lib/speed-quality-frontier-core.mjs";

const pt = (
  engine: string,
  decodeTps: number,
  quality: number | null,
  prefillTps: number | null = null,
): FrontierPoint => ({ engine, decodeTps, prefillTps, quality });

test("frontierDominates enforces strict 2D Pareto dominance and refuses unscored points", () => {
  assert.equal(frontierDominates(pt("a", 120, 0.9), pt("b", 100, 0.85)), true);
  assert.equal(frontierDominates(pt("a", 100, 0.9), pt("b", 100, 0.85)), true);
  assert.equal(frontierDominates(pt("a", 120, 0.85), pt("b", 100, 0.85)), true);
  // Equal points do not dominate each other.
  assert.equal(frontierDominates(pt("a", 100, 0.85), pt("b", 100, 0.85)), false);
  // Trade-off points do not dominate each other.
  assert.equal(frontierDominates(pt("a", 120, 0.8), pt("b", 100, 0.9)), false);
  // Speed-only points with quality=null can never establish 2D dominance.
  assert.equal(frontierDominates(pt("a", 200, null), pt("b", 100, 0.9)), false);
  assert.equal(frontierDominates(pt("a", 200, 0.9), pt("b", 100, null)), false);
});

test("computeParetoFrontier keeps only non-dominated scored points sorted fastest-first", () => {
  const edge = computeParetoFrontier([
    pt("mlx-lm", 90, 0.95),
    pt("llama.cpp", 110, 0.9),
    pt("ollama", 100, 0.85), // dominated by llama.cpp
    pt("omlx", 130, 0.8),
    pt("splash", 150, null), // unscored -> excluded from 2D Pareto frontier
  ]);
  assert.deepEqual(
    edge.map((p) => p.engine),
    ["omlx", "llama.cpp", "mlx-lm"],
  );
});

test("evaluateFamilyStanding handles on-frontier, 2D trailing, speed-only trailing, partial, and unmeasured", () => {
  // 1. On frontier (Orvlet lies on/beyond competitor 2D frontier).
  const onEdge = evaluateFamilyStanding(
    [pt("orvlet-mlx", 115, 0.95)],
    [pt("mlx-lm", 95, 0.95), pt("omlx", 130, 0.8)],
  );
  assert.equal(onEdge.status, "on-frontier");
  assert.equal(onEdge.onOrBeyond, true);
  assert.equal(onEdge.gap, null);
  assert.deepEqual(onEdge.frontier, ["omlx", "mlx-lm"]);

  // 2. Trailing in 2D (dominated by a competitor on speed and quality).
  const trailing2d = evaluateFamilyStanding(
    [pt("orvlet-mlx", 90, 0.85)],
    [pt("mlx-lm", 105, 0.9), pt("omlx", 130, 0.95)],
  );
  assert.equal(trailing2d.status, "trailing");
  assert.equal(trailing2d.onOrBeyond, false);
  assert.equal(trailing2d.gap?.against, "mlx-lm");
  assert.equal(trailing2d.gap?.orvletVariant, "orvlet-mlx");
  assert.equal(trailing2d.gap?.decodeTps, 15);
  assert.equal(trailing2d.gap?.quality, 0.05);
  assert.equal(trailing2d.gap?.basis, "speed-and-quality");

  // 3. Speed-only where competitor is faster -> honestly trailing (speed-only).
  const trailingSpeed = evaluateFamilyStanding(
    [pt("orvlet-mtp", 42.3, null)],
    [pt("mtplx", 47.0, null)],
  );
  assert.equal(trailingSpeed.status, "trailing");
  assert.equal(trailingSpeed.onOrBeyond, false);
  assert.equal(trailingSpeed.gap?.basis, "speed-only");
  assert.equal(trailingSpeed.gap?.decodeTps, 4.7);
  assert.equal(trailingSpeed.gap?.quality, null);

  // 4. Speed-only where Orvlet is faster -> honestly partial (NEVER claims on-frontier without quality!).
  const partialSpeed = evaluateFamilyStanding(
    [pt("orvlet-mlx", 109.2, null)],
    [pt("mlx-lm", 95.6, null)],
  );
  assert.equal(partialSpeed.status, "partial");
  assert.equal(partialSpeed.onOrBeyond, false);
  assert.equal(partialSpeed.gap, null);

  // 5. Orvlet scored quality+speed, zero competitors -> partial.
  const partialOrvletOnly = evaluateFamilyStanding([pt("orvlet-mlx", 75.8, 1.0)], []);
  assert.equal(partialOrvletOnly.status, "partial");
  assert.equal(partialOrvletOnly.onOrBeyond, false);

  // 6. Competitor ran while Orvlet failed/missing -> trailing (orvlet-missing).
  const missingOrvlet = evaluateFamilyStanding([], [pt("mlx-lm", 51.5, null)]);
  assert.equal(missingOrvlet.status, "trailing");
  assert.equal(missingOrvlet.onOrBeyond, false);
  assert.equal(missingOrvlet.gap?.basis, "orvlet-missing");
  assert.equal(missingOrvlet.gap?.orvletVariant, null);

  // 7. Unmeasured -> unmeasured.
  const empty = evaluateFamilyStanding([], []);
  assert.equal(empty.status, "unmeasured");
  assert.equal(empty.onOrBeyond, false);

  // Cross-check TS and JS standing implementations stay identical on every case.
  for (const [o, c] of [
    [[pt("orvlet-mlx", 115, 0.95)], [pt("mlx-lm", 95, 0.95), pt("omlx", 130, 0.8)]],
    [[pt("orvlet-mlx", 90, 0.85)], [pt("mlx-lm", 105, 0.9), pt("omlx", 130, 0.95)]],
    [[pt("orvlet-mtp", 42.3, null)], [pt("mtplx", 47.0, null)]],
    [[pt("orvlet-mlx", 109.2, null)], [pt("mlx-lm", 95.6, null)]],
    [[], [pt("mlx-lm", 51.5, null)]],
    [[], []],
  ] as const) {
    assert.deepEqual(evaluateFamilyStanding(o, c), jsStanding(o, c));
  }
});

test("validateFrontierSnapshot rejects fabricated quality values and dishonest onOrBeyond claims", () => {
  const dishonest: FrontierSnapshot = {
    row: 2926,
    generatedAt: "2026-11-20T00:00:00Z",
    machine: "Apple M5 Max",
    suiteItems: 20,
    metric: "test",
    requiredCompetitors: REQUIRED_COMPETITOR_ENGINES,
    families: [
      {
        family: "bad-family",
        displayName: "Bad Family",
        checkpoint: "bad",
        measuredAt: "2026-11-20T00:00:00Z",
        machine: "Apple M5 Max",
        points: [pt("orvlet-mlx", 100, null), pt("mlx-lm", 90, null)],
        notMeasured: [],
        frontier: ["mlx-lm"],
        status: "on-frontier",
        onOrBeyond: true,
        qualityMeasuredCount: 0,
        gap: null,
        plan: null,
        rerunCommand: "node scripts/frontier-bench-row2926.mjs",
      },
    ],
  };
  const check = validateFrontierSnapshot(dishonest);
  assert.equal(check.ok, false);
  if (!check.ok) {
    assert.ok(check.errors.some((e) => e.includes("onOrBeyond")));
    assert.ok(check.errors.some((e) => e.includes("status")));
  }

  const outOfRange = validateFrontierSnapshot({
    ...dishonest,
    families: [{ ...dishonest.families[0]!, points: [pt("orvlet-mlx", 100, 1.5)] }],
  });
  assert.equal(outOfRange.ok, false);
});

test("checked-in speedQualityFrontier snapshot is valid, non-empty, and tracks all 8 competing engines honestly", () => {
  const check = validateFrontierSnapshot(speedQualityFrontier);
  assert.equal(check.ok, true, check.ok ? "" : check.errors.join("; "));
  assert.ok(speedQualityFrontier.families.length >= 10, "expected >= 10 top model families from committed receipts");

  for (const family of speedQualityFrontier.families) {
    const covered = new Set([
      ...family.points.map((p) => normalizeEngineId(p.engine)),
      ...family.notMeasured.map((n) => normalizeEngineId(n.engine)),
    ]);
    for (const required of REQUIRED_COMPETITOR_ENGINES) {
      assert.ok(covered.has(required), `${family.family} must account for required competitor ${required}`);
    }
    if (!family.onOrBeyond) {
      assert.ok(family.plan && family.plan.length > 10, `${family.family} must provide a concrete remediation plan`);
    }
  }

  const summary = summarizeFrontierSnapshot(speedQualityFrontier);
  assert.equal(summary.totalFamilies, speedQualityFrontier.families.length);
  assert.equal(summary.onFrontierCount, 0, "no committed receipt has run full cross-engine 20-item quality suite yet");
  assert.ok(summary.trailingCount >= 4, "expected real trailing gaps (qwen3-0.6b, qwen3.5-4b, qwen3.8-27b, minimax-m2.1)");
  assert.equal(isOrvletVariant("orvlet-mtp"), true);
  assert.equal(isOrvletVariant("omlx"), false);
  assert.equal(engineDisplayName("lm-studio"), "LM Studio");
  assert.equal(engineDisplayName("mlx_lm"), "mlx-lm");
});
