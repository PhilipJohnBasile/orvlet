// Row 2742: best passing sample becomes the SFT target; grounding pairs carry gold plus two distractors;
// flywheel SFT assembly enforces the 70/30 real-anchor/replay floor and diversity-collapse stop.
import assert from "node:assert/strict";
import test from "node:test";
import {
  assembleFlywheelSftMix,
  buildSftDataset,
  evaluateFlywheelDiversityCollapse,
  validateFlywheelAnchorMix,
} from "../src/rejection-sampling-sft.js";

test("keeps the best passing sample, drops briefs with none, builds grounding pairs", async () => {
  const outs: Record<string, string[]> = { a: ["lo:3", "hi:9", "bad:10"], b: ["bad:5", "bad:6", "bad:7"] };
  const ds = await buildSftDataset({
    briefs: ["a", "b"],
    samples: 3,
    sample: async (b, i) => outs[b]![i]!,
    verify: (_b, o) => ({ score: Number(o.split(":")[1]), passesGate: !o.startsWith("bad") }),
    records: [
      { question: "q1", gold: "g1" },
      { question: "q2", gold: "g2" },
      { question: "q3", gold: "g3" },
    ],
  });
  assert.equal(ds.sft.length, 1);
  assert.equal(ds.sft[0]!.target, "hi:9");
  assert.equal(ds.sft[0]!.candidates.length, 3, "every choice and score is recorded");
  assert.equal(ds.dropped[0]!.brief, "b");
  assert.equal(ds.grounding.length, 3);
  for (const g of ds.grounding) assert.ok(!g.distractors.includes(g.gold) && g.distractors[0] !== g.distractors[1]);
});

test("assembleFlywheelSftMix enforces 70/30 real-anchor floor and refuses pure synthetic recursion", () => {
  const fresh = Array.from({ length: 14 }, (_, i) => ({ id: `f${i}`, score: i + 1 }));
  const anchors = Array.from({ length: 10 }, (_, i) => ({ id: `a${i}` }));
  const exact = assembleFlywheelSftMix({ freshVerified: fresh, realAnchorAndReplay: anchors });
  assert.equal(exact.freshKept.length, 14);
  assert.equal(exact.anchorKept.length, 6);
  assert.ok(Math.abs(exact.anchorShare - 0.3) < 1e-12);
  assert.ok(Math.abs(exact.syntheticShare - 0.7) < 1e-12);

  // Scarce anchors (3 anchors, 14 fresh): caps fresh to floor(3 * 0.7 / 0.3) = 7 highest-scored items
  const capped = assembleFlywheelSftMix({ freshVerified: fresh, realAnchorAndReplay: anchors.slice(0, 3) });
  assert.equal(capped.anchorKept.length, 3);
  assert.equal(capped.freshKept.length, 7);
  assert.equal(capped.freshDroppedCount, 7);
  assert.ok(capped.anchorShare >= 0.3);
  assert.deepEqual(
    capped.freshKept.map((item) => item.id),
    ["f7", "f8", "f9", "f10", "f11", "f12", "f13"],
  );

  // Pure synthetic negative control: 0 anchor items must throw and fail validation
  assert.throws(() => assembleFlywheelSftMix({ freshVerified: fresh, realAnchorAndReplay: [] }), /pure synthetic recursion/u);
  assert.equal(validateFlywheelAnchorMix({ freshCount: 10, anchorCount: 0 }).reason, "pure_synthetic_recursion");
  assert.equal(validateFlywheelAnchorMix({ freshCount: 8, anchorCount: 2 }).reason, "anchor_share_below_floor");
  assert.equal(validateFlywheelAnchorMix({ freshCount: 7, anchorCount: 3 }).valid, true);
});

test("evaluateFlywheelDiversityCollapse stops when pass@1 rises while pass@k is flat or falling", () => {
  const collapsed = evaluateFlywheelDiversityCollapse([
    { round: 1, passAt1: 0.2, passAtK: 0.52 },
    { round: 2, passAt1: 0.29, passAtK: 0.51 },
  ]);
  assert.equal(collapsed.collapsed, true);
  assert.equal(collapsed.signal, "stop_flywheel_diversity_collapse");
  assert.equal(collapsed.triggeredAtRound, 2);

  const flatPassK = evaluateFlywheelDiversityCollapse(
    [
      { round: 1, passAt1: 0.3, passAtK: 0.6 },
      { round: 2, passAt1: 0.35, passAtK: 0.6 },
    ],
    { k: 4 },
  );
  assert.equal(flatPassK.collapsed, true);
  assert.equal(flatPassK.signal, "stop_flywheel_diversity_collapse");

  // Negative control: pass@8 rises alongside pass@1 -> continue
  const healthy = evaluateFlywheelDiversityCollapse([
    { round: 1, passAt1: 0.2, passAtK: 0.52 },
    { round: 2, passAt1: 0.27, passAtK: 0.61 },
  ]);
  assert.equal(healthy.collapsed, false);
  assert.equal(healthy.signal, "continue_flywheel");

  assert.throws(() => evaluateFlywheelDiversityCollapse([], { k: 2 }), /k >= 4/u);
});

test("buildSftDataset integrates 70/30 anchor mixing and stops immediately on diversity collapse", async () => {
  const halted = await buildSftDataset({
    briefs: ["b1", "b2"],
    samples: 2,
    sample: async () => {
      throw new Error("must not sample after diversity collapse");
    },
    verify: () => ({ score: 1, passesGate: true }),
    roundHistory: [
      { round: 1, passAt1: 0.25, passAtK: 0.58 },
      { round: 2, passAt1: 0.34, passAtK: 0.56 },
    ],
  });
  assert.equal(halted.sft.length, 0);
  assert.equal(halted.diversityCollapse?.signal, "stop_flywheel_diversity_collapse");
  assert.equal(halted.dropped.length, 2);

  const mixedDs = await buildSftDataset({
    briefs: ["b1", "b2", "b3", "b4", "b5", "b6", "b7", "b8", "b9", "b10"],
    samples: 1,
    sample: async (b) => `out:${b}`,
    verify: (b) => ({ score: Number(b.slice(1)), passesGate: true }),
    anchorRecords: [
      { brief: "real-1", target: "gold-1", source: "real_anchor" },
      { brief: "real-2", target: "gold-2", source: "seed_replay" },
      { brief: "real-3", target: "gold-3", source: "real_anchor" },
    ],
    minAnchorShare: 0.3,
  });
  assert.equal(mixedDs.flywheelMix?.anchorKeptCount, 3);
  assert.equal(mixedDs.flywheelMix?.freshKeptCount, 7);
  assert.ok((mixedDs.flywheelMix?.anchorShare ?? 0) >= 0.3);
  assert.equal(mixedDs.sft.length, 10);
});
