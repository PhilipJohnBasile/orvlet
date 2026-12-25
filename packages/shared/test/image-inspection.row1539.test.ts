// Run with: pnpm exec tsx --test packages/shared/test/image-inspection.row1539.test.ts
// Iterative visual inspection geometry (specs/openai-announcement-parity-2025-2026.md, "Row1539
// pixel contract"): region validation, crop/rotate/zoom composition, pixel provenance against a
// reference pixel-array implementation, source freshness, budgets and observation filtering.
// Pure: no image decoding, no model, no I/O.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDerivedView,
  checkSourceFreshness,
  nextPassAllowed,
  observationsForCurrentSource,
  validateRegion,
  validateSourceIdentity,
  type ImageSourceIdentity,
  type ImageTransform,
  type RegionObservation,
} from "../src/image-inspection.ts";

const hash = "a".repeat(64);
const source: ImageSourceIdentity = {
  sourceId: "att-1",
  contentHash: hash,
  revision: "rev-1",
  width: 5,
  height: 3,
};

/** Reference grid: value encodes the source pixel so any mis-mapping is visible. */
function grid(width: number, height: number): number[][] {
  return Array.from({ length: height }, (_, y) => Array.from({ length: width }, (_, x) => y * 100 + x));
}

/** Reference forward transforms on pixel arrays, independent of the inverse mapping under test. */
function applyReference(pixels: number[][], transform: ImageTransform): number[][] {
  const height = pixels.length;
  const width = pixels[0].length;
  switch (transform.kind) {
    case "crop": {
      const { x, y, width: w, height: h } = transform.region;
      return Array.from({ length: h }, (_, r) => pixels[y + r].slice(x, x + w));
    }
    case "rotate": {
      if (transform.quarterTurns === 2) {
        return Array.from({ length: height }, (_, r) => [...pixels[height - 1 - r]].reverse());
      }
      if (transform.quarterTurns === 1) {
        // Clockwise: new[row][col] = old[height - 1 - col][row].
        return Array.from({ length: width }, (_, r) =>
          Array.from({ length: height }, (_, c) => pixels[height - 1 - c][r]),
        );
      }
      // Counter-clockwise (three clockwise turns): new[row][col] = old[col][width - 1 - row].
      return Array.from({ length: width }, (_, r) =>
        Array.from({ length: height }, (_, c) => pixels[c][width - 1 - r]),
      );
    }
    case "zoom": {
      const f = transform.factor;
      return Array.from({ length: height * f }, (_, r) =>
        Array.from({ length: width * f }, (_, c) => pixels[Math.floor(r / f)][Math.floor(c / f)]),
      );
    }
  }
}

test("region validation rejects non-integer, empty and out-of-bounds selections", () => {
  const bounds = { width: 5, height: 3 };
  assert.deepEqual(validateRegion({ x: 0, y: 0, width: 5, height: 3 }, bounds), { ok: true });
  assert.deepEqual(validateRegion({ x: 0.5, y: 0, width: 2, height: 2 }, bounds), {
    ok: false,
    reason: "non-integer-region",
  });
  assert.deepEqual(validateRegion({ x: Number.NaN, y: 0, width: 2, height: 2 }, bounds), {
    ok: false,
    reason: "non-integer-region",
  });
  assert.deepEqual(validateRegion({ x: 0, y: 0, width: 0, height: 2 }, bounds), {
    ok: false,
    reason: "empty-region",
  });
  assert.deepEqual(validateRegion({ x: 4, y: 0, width: 2, height: 1 }, bounds), {
    ok: false,
    reason: "region-out-of-bounds",
  });
  assert.deepEqual(validateRegion({ x: -1, y: 0, width: 1, height: 1 }, bounds), {
    ok: false,
    reason: "region-out-of-bounds",
  });
});

test("source identity must carry a hash, a revision and positive integer dimensions", () => {
  assert.deepEqual(validateSourceIdentity(source), { ok: true });
  assert.deepEqual(validateSourceIdentity({ ...source, contentHash: "ABC" }), {
    ok: false,
    reason: "invalid-source",
  });
  assert.deepEqual(validateSourceIdentity({ ...source, revision: " " }), {
    ok: false,
    reason: "invalid-source",
  });
  assert.deepEqual(validateSourceIdentity({ ...source, width: 0 }), { ok: false, reason: "invalid-source" });
});

test("derived pixels equal the reference transform for crop, rotate and zoom chains", () => {
  const original = grid(source.width, source.height);
  const chains: ImageTransform[][] = [
    [{ kind: "rotate", quarterTurns: 1 }],
    [{ kind: "rotate", quarterTurns: 2 }],
    [{ kind: "rotate", quarterTurns: 3 }],
    [{ kind: "crop", region: { x: 1, y: 1, width: 3, height: 2 } }],
    [{ kind: "zoom", factor: 3 }],
    [
      { kind: "crop", region: { x: 1, y: 0, width: 4, height: 3 } },
      { kind: "rotate", quarterTurns: 1 },
      { kind: "zoom", factor: 2 },
    ],
    [
      { kind: "rotate", quarterTurns: 3 },
      { kind: "crop", region: { x: 0, y: 2, width: 2, height: 3 } },
      { kind: "rotate", quarterTurns: 2 },
    ],
  ];
  for (const chain of chains) {
    const built = buildDerivedView(source, chain);
    assert.equal(built.ok, true, JSON.stringify(chain));
    if (!built.ok) continue;
    const view = built.view;
    let expected = original;
    for (const transform of chain) expected = applyReference(expected, transform);
    assert.equal(expected.length, view.dimensions.height);
    assert.equal(expected[0].length, view.dimensions.width);
    for (let y = 0; y < view.dimensions.height; y += 1) {
      for (let x = 0; x < view.dimensions.width; x += 1) {
        const src = view.toSource({ x, y });
        assert.equal(
          original[src.y][src.x],
          expected[y][x],
          `pixel (${x},${y}) of ${JSON.stringify(chain)} must map to the reference source pixel`,
        );
        assert.equal(expected[y][x], original[src.y][src.x]);
      }
    }
  }
});

test("source boxes contain every source pixel that a selected view region came from", () => {
  const built = buildDerivedView(source, [
    { kind: "crop", region: { x: 1, y: 0, width: 4, height: 3 } },
    { kind: "rotate", quarterTurns: 1 },
  ]);
  assert.equal(built.ok, true);
  if (!built.ok) return;
  const box = built.view.sourceBox({ x: 0, y: 0, width: 1, height: 1 });
  const mapped = built.view.toSource({ x: 0, y: 0 });
  assert.ok(mapped.x >= box.x && mapped.x < box.x + box.width);
  assert.ok(mapped.y >= box.y && mapped.y < box.y + box.height);
  // The whole view maps to the cropped source area, not outside the original image.
  const whole = built.view.sourceBox({ x: 0, y: 0, width: built.view.dimensions.width, height: built.view.dimensions.height });
  assert.deepEqual(whole, { x: 1, y: 0, width: 4, height: 3 });
});

test("invalid transforms are rejected with a reason and never produce a view", () => {
  assert.deepEqual(buildDerivedView(source, [{ kind: "crop", region: { x: 3, y: 0, width: 3, height: 1 } }]), {
    ok: false,
    reason: "region-out-of-bounds",
  });
  assert.deepEqual(buildDerivedView(source, [{ kind: "rotate", quarterTurns: 4 as 1 }]), {
    ok: false,
    reason: "invalid-rotation",
  });
  assert.deepEqual(buildDerivedView(source, [{ kind: "zoom", factor: 1.5 }]), {
    ok: false,
    reason: "invalid-zoom-factor",
  });
  assert.deepEqual(buildDerivedView(source, [{ kind: "zoom", factor: 9 }]), {
    ok: false,
    reason: "invalid-zoom-factor",
  });
  const many: ImageTransform[] = Array.from({ length: 9 }, () => ({ kind: "rotate" as const, quarterTurns: 2 as const }));
  assert.deepEqual(buildDerivedView(source, many), { ok: false, reason: "too-many-operations" });
  assert.deepEqual(buildDerivedView({ ...source, width: 4000, height: 4000 }, [{ kind: "zoom", factor: 8 }]), {
    ok: false,
    reason: "view-too-large",
  });
  assert.deepEqual(buildDerivedView(source, [{ kind: "unknown" } as unknown as ImageTransform]), {
    ok: false,
    reason: "unknown-operation",
  });
});

test("identity keys are deterministic and change with source identity or transform chain", () => {
  const chain: ImageTransform[] = [{ kind: "zoom", factor: 2 }];
  const a = buildDerivedView(source, chain);
  const b = buildDerivedView(source, [{ kind: "zoom", factor: 2 }]);
  const c = buildDerivedView(source, [{ kind: "zoom", factor: 3 }]);
  const d = buildDerivedView({ ...source, revision: "rev-2" }, chain);
  assert.ok(a.ok && b.ok && c.ok && d.ok);
  if (!a.ok || !b.ok || !c.ok || !d.ok) return;
  assert.equal(a.view.identityKey, b.view.identityKey);
  assert.notEqual(a.view.identityKey, c.view.identityKey);
  assert.notEqual(a.view.identityKey, d.view.identityKey);
});

test("source freshness reports changed, deleted and unchanged originals", () => {
  assert.deepEqual(checkSourceFreshness(source, { ...source }), { status: "current" });
  assert.deepEqual(checkSourceFreshness(source, { ...source, contentHash: "b".repeat(64) }), {
    status: "changed",
    fields: ["contentHash"],
  });
  assert.deepEqual(checkSourceFreshness(source, { ...source, revision: "rev-9", width: 6 }), {
    status: "changed",
    fields: ["revision", "dimensions"],
  });
  assert.deepEqual(checkSourceFreshness(source, null), { status: "deleted" });
});

test("pass budgets stop at passes, pixels, time and cancellation in that order", () => {
  const budget = { maxPasses: 3, maxPixels: 1000, maxSeconds: 60 };
  assert.deepEqual(nextPassAllowed(budget, { passes: 0, pixels: 0, seconds: 0 }, 400, false), { allowed: true });
  assert.deepEqual(nextPassAllowed(budget, { passes: 3, pixels: 0, seconds: 0 }, 1, false), {
    allowed: false,
    reason: "passes-exhausted",
  });
  assert.deepEqual(nextPassAllowed(budget, { passes: 1, pixels: 0, seconds: 61 }, 1, false), {
    allowed: false,
    reason: "time-exhausted",
  });
  assert.deepEqual(nextPassAllowed(budget, { passes: 1, pixels: 700, seconds: 0 }, 400, false), {
    allowed: false,
    reason: "pixels-exhausted",
  });
  assert.deepEqual(nextPassAllowed(budget, { passes: 0, pixels: 0, seconds: 0 }, 1, true), {
    allowed: false,
    reason: "cancelled",
  });
});

test("observations from a superseded source identity are discarded, not reported", () => {
  const live = buildDerivedView(source, [{ kind: "zoom", factor: 2 }]);
  const stale = buildDerivedView({ ...source, contentHash: "c".repeat(64) }, [{ kind: "zoom", factor: 2 }]);
  assert.ok(live.ok && stale.ok);
  if (!live.ok || !stale.ok) return;
  const observations: RegionObservation[] = [
    { viewIdentityKey: live.view.identityKey, box: { x: 0, y: 0, width: 1, height: 1 }, status: "observed", helperLabel: "helper-a" },
    { viewIdentityKey: stale.view.identityKey, box: { x: 0, y: 0, width: 1, height: 1 }, status: "observed" },
    { viewIdentityKey: live.view.identityKey, box: { x: 1, y: 1, width: 1, height: 1 }, status: "unreadable" },
  ];
  const result = observationsForCurrentSource(observations, new Set([live.view.identityKey]));
  assert.equal(result.kept.length, 2);
  assert.equal(result.discarded, 1);
  assert.ok(result.kept.every((observation) => observation.viewIdentityKey === live.view.identityKey));
});
