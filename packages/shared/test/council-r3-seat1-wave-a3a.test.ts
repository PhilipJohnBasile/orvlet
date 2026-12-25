import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";
import { DualSlotScheduler, planDualSlot, servingProfile } from "../src/wave-a3/serving-profiles-and-dual-slot.js";
import {
  architecturePrimitives, composeServing, scheduleFingerprint, verifySchedule,
} from "../src/wave-a3/composable-serving-and-exotic-abi.js";
import {
  IdleResidency, admitPrefill, boundarySnapshot, cacheDisposition, cachedSequenceLength,
  encodeCheckpoint, engramReadAhead, recoverCheckpoints, releasableSwaBytes, resourcesToReclaim,
  sanitizeVision, toolFinishReason, verifyWoADedup, writeSavings,
} from "../src/wave-a3/long-context-wal-and-cache-safety.js";

test("3357: strict defaults, explicit fast consent and canonical provenance", () => {
  assert.equal(servingProfile().provenance, "strict-bit-exact-policy");
  assert.throws(() => servingProfile({ kernels: ["exact", "fused-masked-verify"] }), /exact kernels/);
  assert.throws(() => servingProfile({ profile: "fast" }), /explicit/);
  assert.throws(() => servingProfile({ kernels: [] }), /Invalid/);
  assert.deepEqual(servingProfile({
    profile: "fast", allowNondeterminism: true, kernels: ["quantized", "speculative", "quantized"],
  }), { profile: "fast", kernels: ["speculative", "quantized"], provenance: "fast-nondeterministic-opt-in" });
});

const dual = {
  primary: { weightsBytes: 18e9, kvBytes: 2e9, wiredLimitBytes: 20e9 },
  fimSidecar: { weightsBytes: 1.64e9, kvBytes: 0.36e9, wiredLimitBytes: 2e9 },
  unifiedBytes: 32e9, recommendedWorkingSetBytes: 30e9, osReserveBytes: 8e9, metalBytes: 2e9,
  prefillChunk: 512,
};

test("3360: wired and OS headroom boundaries", () => {
  assert.equal(planDualSlot(dual).totalBytes, 24e9);
  assert.throws(() => planDualSlot({ ...dual, osReserveBytes: dual.osReserveBytes + 1 }), /headroom/);
  assert.throws(() => planDualSlot({ ...dual, recommendedWorkingSetBytes: 30e9 - 1 }), /headroom/);
  assert.throws(() => planDualSlot({
    ...dual, fimSidecar: { ...dual.fimSidecar, kvBytes: dual.fimSidecar.kvBytes + 1 },
  }), /wired limit/);
  assert.throws(() => planDualSlot({ ...dual, prefillChunk: 513 }), /chunk/);
});

test("3360: Tab work preempts at a boundary and stale callbacks cannot complete resumed work", () => {
  const scheduler = new DualSlotScheduler(dual);
  const coding = scheduler.enqueue("primary");
  assert.equal(scheduler.dispatch(), coding);
  assert.equal(scheduler.cooperativeBoundary(coding), false);
  const tab = scheduler.enqueue("fimSidecar");
  const nextTab = scheduler.enqueue("fimSidecar");
  assert.equal(scheduler.dispatch(), undefined);
  assert.equal(scheduler.cooperativeBoundary(coding), true);
  assert.equal(scheduler.dispatch(), tab);
  assert.throws(() => scheduler.evict("fimSidecar"), /pinned/);
  assert.throws(() => scheduler.evict("primary"), /outstanding/);
  scheduler.complete(tab);
  assert.equal(scheduler.dispatch(), nextTab);
  scheduler.complete(nextTab);
  const resumed = scheduler.dispatch();
  assert.ok(resumed);
  assert.equal(resumed.request, coding.request);
  assert.throws(() => scheduler.complete(coding), /Stale/);
  scheduler.complete(resumed);
  scheduler.evict("primary");
  assert.throws(() => scheduler.enqueue("primary"), /unavailable/);
});

const featureSet = [
  "parallel", "segPagedAsymKV", "avmp", "draftCalibration", "traversalVerification", "treeWY",
] as const;
const cost = { bytes: 6, latencyUs: 2 };
const serving = {
  target: { model: "fixture", quant: "4-bit", soc: "fixture-tier", workload: "tools" },
  features: featureSet, parallel: 2, queryLength: 3, draftTemperature: 0.4, treeNodes: 64,
  base: cost, overhead: Object.fromEntries(featureSet.map((feature) => [feature, cost])),
  limit: { bytes: 132, latencyUs: 44 },
};
const qualification = {
  target: serving.target, features: featureSet, parallel: serving.parallel, queryLength: serving.queryLength,
  fastProfileReceiptSha256: "a".repeat(64), qualityLowerBoundPoints: -0.49, toolJsonRegressions: 0,
  parallelOrVerifySpeedup: 1.8, segPagedSpeedup: 0.98,
  draftTemperature: serving.draftTemperature, treeNodes: serving.treeNodes,
  pairs: featureSet.flatMap((left, index) =>
    featureSet.slice(index + 1).map((right) => ({ features: [left, right] as const, overhead: cost }))),
};

test("3363: exact-set evidence admits all six features and charges all 15 pairs", () => {
  const plan = composeServing({ ...serving, qualification });
  assert.deepEqual(plan.total, serving.limit);
  assert.deepEqual(composeServing({ ...serving, features: [...featureSet].reverse(), qualification }), plan);
  assert.throws(() => composeServing(serving), /parallel \+ segPagedAsymKV/);
  assert.throws(() => composeServing({
    ...serving, qualification: { ...qualification, pairs: qualification.pairs.slice(0, -1) },
  }), /traversalVerification \+ treeWY/);
  assert.throws(() => composeServing({ ...serving, qualification, queryLength: 4 }), /exact workload/);
  assert.throws(() => composeServing({ ...serving, qualification, queryLength: 0 }), /dimensions/);
  assert.throws(() => composeServing({ ...serving, qualification, draftTemperature: 0.61 }), /temperature/);
  assert.throws(() => composeServing({ ...serving, qualification, treeNodes: 7 }), /node count/);
  assert.throws(() => composeServing({
    ...serving, qualification: { ...qualification, qualityLowerBoundPoints: -0.5 },
  }), /quality/);
  assert.throws(() => composeServing({
    ...serving, qualification: { ...qualification, toolJsonRegressions: 1 },
  }), /tool JSON/);
  assert.throws(() => composeServing({
    ...serving, qualification: { ...qualification, segPagedSpeedup: 0.97 },
  }), /0.98x/);
  assert.throws(() => composeServing({
    ...serving, qualification, limit: { ...serving.limit, bytes: 131 },
  }), /memory budget/);
  assert.throws(() => composeServing({
    ...serving, qualification, limit: { ...serving.limit, latencyUs: 43 },
  }), /latency budget/);
});

const schedule = {
  version: 1, mode: "inert",
  layers: [
    { index: 0, primitive: "CoreAttention" }, { index: 1, primitive: "Engram" },
    { index: 2, primitive: "mHC" }, { index: 3, primitive: "Loop" },
  ],
  anchors: [0, 2],
  transitions: [
    { transitionId: "skip", parentState: "root", depth: 2, commitBoundary: 0, action: "skip" },
    { transitionId: "exit", parentState: "skip", depth: 3, commitBoundary: 2, action: "exit" },
  ],
} as const;

test("3364: schedule fingerprint binds ordered layers and inert transitions", () => {
  assert.equal(Object.keys(architecturePrimitives).length, 8);
  const checksum = scheduleFingerprint(schedule);
  assert.equal(verifySchedule({ ...schedule, checksum }), checksum);
  assert.throws(() => verifySchedule({ ...schedule, anchors: [0], checksum }), /checksum/);
  const anchorCrossing = { ...schedule, anchors: [0, 1, 2] };
  assert.throws(() => verifySchedule({
    ...anchorCrossing, checksum: scheduleFingerprint(anchorCrossing),
  }), /anchor/);
  const reversed = { ...schedule, transitions: [...schedule.transitions].reverse() };
  assert.throws(() => verifySchedule({ ...reversed, checksum: scheduleFingerprint(reversed) }), /transition/);
  const disordered = { ...schedule, layers: [...schedule.layers].reverse() };
  assert.throws(() => verifySchedule({
    ...disordered, checksum: scheduleFingerprint(disordered),
  }), /layer order/);
});

test("3370: idle refresh only after continuous idle and on a monotonic clock", () => {
  const idle = new IdleResidency(0);
  assert.equal(idle.observe(100, true), false);
  assert.equal(idle.observe(1099, true), false);
  assert.equal(idle.observe(1100, true), true);
  assert.equal(idle.observe(2100, false), false);
  assert.equal(idle.observe(2200, true), false);
  assert.equal(idle.observe(3200, true), true);
  assert.throws(() => idle.observe(3199, true), /backwards/);
  const disabled = new IdleResidency(0, "0");
  disabled.observe(0, true);
  assert.equal(disabled.observe(300000, true), false);
  assert.throws(() => new IdleResidency(0, "1e3"), /configuration/);
});

test("3370: route pricing, bounded reclaim, one wo_a, typed finish and per-agent cache override", () => {
  const budget = {
    route: "sparse", sparseKernelReady: true, sparseBytes: 50, denseBytes: 100,
    availableBytes: 70, pendingReclaimBytes: 10, foreignDecodeReserveBytes: 10,
  } as const;
  assert.equal(admitPrefill(budget), 50);
  assert.throws(() => admitPrefill({ ...budget, sparseKernelReady: false }), /unavailable/);
  assert.throws(() => admitPrefill({ ...budget, route: "dense" }), /memory/);
  assert.throws(() => admitPrefill({ ...budget, pendingReclaimBytes: 11 }), /memory/);
  const weight = { tensor: "wo_a", format: "MXFP8", bytes: 32 };
  assert.equal(verifyWoADedup([weight]), 32);
  assert.throws(() => verifyWoADedup([weight, { ...weight, format: "BF16" }]), /single/);
  assert.equal(resourcesToReclaim(498998, 1), 0);
  assert.equal(resourcesToReclaim(498998, 2), 1);
  assert.throws(() => resourcesToReclaim(0, 499000), /unadmittable/);
  assert.equal(toolFinishReason(true, "truncated"), "invalid_tool_call");
  assert.equal(toolFinishReason(true, "invalid"), "invalid_tool_call");
  assert.equal(toolFinishReason(true, "valid"), "tool_calls");
  assert.equal(toolFinishReason(false, "none"), "stop");
  const refs = { active: 0, queued: 0, checkpoints: 0 };
  assert.equal(cacheDisposition({ ...refs, keepCacheInRam: "inherit", defaultKeep: true }), "retain");
  assert.equal(cacheDisposition({ ...refs, keepCacheInRam: "on", defaultKeep: false }), "retain");
  assert.equal(cacheDisposition({ ...refs, keepCacheInRam: "off", defaultKeep: true }), "spill");
  assert.equal(cacheDisposition({ ...refs, queued: 1, keepCacheInRam: "off", defaultKeep: false }), "retain");
});

const full = { kind: "BatchKVCache", rank: 4, length: 17000 } as const;
const rotating = { kind: "RotatingKVCache", rank: 4, length: 512 } as const;

test("3381: save, restore and append retain absolute sequence length", () => {
  const saved = cachedSequenceLength([rotating, full]);
  assert.equal(saved, 17000);
  assert.equal(cachedSequenceLength([{ ...rotating, absoluteOffset: saved }]), saved);
  assert.equal(cachedSequenceLength([rotating, { ...full, length: saved + 1 }], saved), 17001);
  assert.throws(() => cachedSequenceLength([rotating]), /global sequence/);
  assert.throws(() => cachedSequenceLength([full], saved + 1), /regressed/);
  assert.throws(() => cachedSequenceLength([full, { ...rotating, absoluteOffset: 512 }]), /inconsistent/);
});

test("3381: skip durable append-only snapshots and batch-deduplicate verify reads", () => {
  const candidate = { members: [full], durableDeltas: true, snapshotBytes: 91, deltaBytes: 9 };
  assert.deepEqual(boundarySnapshot(candidate), {
    skip: true, writtenBytes: 9, avoidedBytes: 91, avoidedFraction: 0.91,
  });
  assert.equal(boundarySnapshot({ ...candidate, members: [full, rotating] }).writtenBytes, 100);
  assert.equal(boundarySnapshot({ ...candidate, durableDeltas: false }).skip, false);
  assert.equal(boundarySnapshot({ ...candidate, members: [{ ...full, rank: 3 }] }).skip, false);
  assert.throws(() => boundarySnapshot({ ...candidate, deltaBytes: -1 }), /size/);
  assert.deepEqual(engramReadAhead([[99], [8, 2], [2, 7]], 1, 2), [2, 7, 8]);
  assert.throws(() => engramReadAhead([[1]], 0, 2), /window/);
  assert.throws(() => engramReadAhead([[-1]], 0, 1), /row/);
});

test("3398: WAL recovers 303K of 306K across every torn-frame boundary", () => {
  const context = "workspace:会話/session";
  const initial = Buffer.from("checkpoint 303K");
  const extended = Buffer.from("checkpoint 306K");
  const first = encodeCheckpoint(context, 303000, initial, null);
  const last = encodeCheckpoint(context, 306000, extended, first.id);
  const prefix = first.prepare + first.commit;
  const tail = last.prepare + last.commit;
  const blobs = new Map([[first.checkpoint.contentHash, initial], [last.checkpoint.contentHash, extended]]);
  const read = (hash: string) => blobs.get(hash);
  for (let length = 0; length < tail.length; length++) {
    const result = recoverCheckpoints(prefix + tail.slice(0, length), context, read);
    assert.equal(result.latest?.tokens, 303000);
    assert.equal(result.safeBytes, Buffer.byteLength(prefix));
    assert.equal(result.damagedTail, length > 0);
  }
  assert.equal(recoverCheckpoints(prefix + tail, context, read).latest?.tokens, 306000);
  assert.equal(recoverCheckpoints(prefix + tail, "foreign", read).latest, undefined);
  assert.equal(recoverCheckpoints(prefix + tail.replace("306000", "306001"), context, read).latest?.id, first.id);
  blobs.set(last.checkpoint.contentHash, Buffer.alloc(extended.length));
  assert.equal(recoverCheckpoints(prefix + tail, context, read).latest?.id, first.id);
  const fork = encodeCheckpoint(context, 307000, extended, null);
  assert.equal(recoverCheckpoints(prefix + fork.prepare + fork.commit, context, read).latest?.id, first.id);
});

test("3398: SWA release preserves queued and checkpoint refs and accounts for GDN savings", () => {
  const allocation = { bytes: 1024, active: 0, queued: 0, checkpoints: 0 };
  assert.equal(releasableSwaBytes(allocation), 1024);
  assert.equal(releasableSwaBytes({ ...allocation, queued: 1 }), 0);
  assert.equal(releasableSwaBytes({ ...allocation, checkpoints: 1 }), 0);
  assert.equal(writeSavings(100, 32).avoidedFraction, 0.68);
  assert.equal(writeSavings(100, 15).avoidedFraction, 0.85);
  assert.throws(() => writeSavings(100, 101), /accounting/);
});

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=", "base64");
const vision = {
  mime: "image/png", base64: png.toString("base64"), maxBytes: png.length, maxDimension: 2048, maxPixels: 1000,
};

test("3398: vision accepts wrapped URL-safe unpadded images and fails closed on malformed payloads", () => {
  for (let index = 0; index < 65; index++) {
    const urlSafe = png.toString("base64url");
    const accepted = sanitizeVision({ ...vision, base64: urlSafe.slice(0, 40) + "\r\n" + urlSafe.slice(40) });
    assert.equal(accepted.width, 1);
    assert.deepEqual(accepted.bytes, png);
  }
  assert.throws(() => sanitizeVision({ ...vision, mime: "image/jpeg" }), /signature/);
  assert.throws(() => sanitizeVision({ ...vision, maxBytes: png.length - 1 }), /decoded cap/);
  assert.throws(() => sanitizeVision({ ...vision, base64: "AB==" }), /Noncanonical/);
  assert.throws(() => sanitizeVision({ ...vision, base64: "+_AB" }), /Malformed/);
  assert.throws(() => sanitizeVision({ ...vision, base64: png.subarray(0, 33).toString("base64") }), /structure/);
  const oversized = Buffer.from(png);
  oversized.writeUInt32BE(1024, 16);
  assert.throws(() => sanitizeVision({ ...vision, base64: oversized.toString("base64") }), /dimensions/);
});
