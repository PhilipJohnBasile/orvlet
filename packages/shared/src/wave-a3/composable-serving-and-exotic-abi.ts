import { createHash } from "node:crypto";
import { isCount } from "./serving-profiles-and-dual-slot.js";

const featureOrder = [
  "parallel", "segPagedAsymKV", "avmp", "draftCalibration", "traversalVerification", "treeWY",
] as const;
type Feature = typeof featureOrder[number];
interface Cost { bytes: number; latencyUs: number }
interface Target { model: string; quant: string; soc: string; workload: string }
interface PairEvidence {
  features: readonly [Feature, Feature];
  overhead: Cost;
}
interface Qualification {
  target: Target;
  fastProfileReceiptSha256: string;
  qualityLowerBoundPoints: number;
  toolJsonRegressions: number;
  parallelOrVerifySpeedup?: number;
  segPagedSpeedup?: number;
  features: readonly Feature[];
  pairs: readonly PairEvidence[];
  parallel: number;
  queryLength: number;
  draftTemperature?: number;
  treeNodes?: number;
}

export function composeServing(input: {
  target: Target;
  features: readonly Feature[];
  parallel: number;
  queryLength: number;
  draftTemperature?: number;
  treeNodes?: number;
  qualification?: Qualification;
  base: Cost;
  overhead: Partial<Record<Feature, Cost>>;
  limit: Cost;
}) {
  const { target, parallel, queryLength, draftTemperature, treeNodes, qualification } = input;
  const features = featureOrder.filter((feature) => input.features.includes(feature));
  if (features.length !== input.features.length || !isCount(parallel, 1) || !isCount(queryLength, 1)
      || (parallel > 1) !== features.includes("parallel")
      || ![target.model, target.quant, target.soc, target.workload].every((part) => part.trim())) {
    throw new Error("Invalid serving features, target or dimensions");
  }
  if (features.includes("draftCalibration")
    ? draftTemperature === undefined || !Number.isFinite(draftTemperature)
      || draftTemperature < 0.4 || draftTemperature > 0.6
    : draftTemperature !== undefined) {
    throw new Error("Draft Calibration requires a temperature from 0.4 through 0.6");
  }
  if (features.includes("treeWY") ? ![8, 16, 32, 64].some((size) => size === treeNodes)
    : treeNodes !== undefined) {
    throw new Error("TreeWY requires a supported node count");
  }

  const costs = [input.base];
  for (const feature of features) {
    const cost = input.overhead[feature];
    if (!cost) throw new Error(`Missing ${feature} overhead`);
    costs.push(cost);
  }
  const pairs = qualification?.pairs ?? [];
  for (const [index, left] of features.entries()) {
    for (const right of features.slice(index + 1)) {
      const matches = pairs.filter(({ features: [a, b] }) =>
        (a === left && b === right) || (a === right && b === left));
      const evidence = matches.length === 1 ? matches[0] : undefined;
      if (!evidence) throw new Error(`Unqualified serving pair: ${left} + ${right}`);
      costs.push(evidence.overhead);
    }
  }
  if (features.length > 1 && (!qualification
      || qualification.features.length !== features.length
      || !features.every((feature) => qualification.features.includes(feature))
      || pairs.length !== features.length * (features.length - 1) / 2
      || qualification.parallel !== parallel || qualification.queryLength !== queryLength
      || qualification.draftTemperature !== draftTemperature || qualification.treeNodes !== treeNodes
      || !sameTarget(qualification.target, target))) {
    throw new Error("Serving composition lacks exact workload qualification");
  }
  if (features.length > 1 && qualification) validateQualification(qualification, features);

  const total = costs.reduce((sum, cost) => {
    validateCost(cost);
    return { bytes: sum.bytes + cost.bytes, latencyUs: sum.latencyUs + cost.latencyUs };
  }, { bytes: 0, latencyUs: 0 });
  validateCost(total);
  validateCost(input.limit);
  if (total.bytes > input.limit.bytes) throw new Error("Serving plan exceeds memory budget");
  if (total.latencyUs > input.limit.latencyUs) throw new Error("Serving plan exceeds latency budget");
  return {
    version: 1,
    target: { model: target.model, quant: target.quant, soc: target.soc, workload: target.workload },
    features, parallel, queryLength, draftTemperature, treeNodes, total,
  } as const;
}

function sameTarget(a: Target, b: Target) {
  return a.model === b.model && a.quant === b.quant && a.soc === b.soc && a.workload === b.workload;
}

function validateCost(cost: Cost) {
  if (!isCount(cost.bytes) || !isCount(cost.latencyUs)) throw new Error("Invalid serving cost");
}

function validateQualification(proof: Qualification, features: readonly Feature[]) {
  if (!/^[a-f0-9]{64}$/.test(proof.fastProfileReceiptSha256)) {
    throw new Error("Missing Phase 1 fast-profile receipt digest");
  }
  if (!Number.isFinite(proof.qualityLowerBoundPoints) || proof.qualityLowerBoundPoints <= -0.5
      || proof.toolJsonRegressions !== 0) {
    throw new Error("Serving composition failed quality or tool JSON qualification");
  }
  const needsVerifyFloor = features.some((feature) =>
    feature === "parallel" || feature === "traversalVerification" || feature === "treeWY");
  if (needsVerifyFloor && !meetsFloor(proof.parallelOrVerifySpeedup, 1.8)) {
    throw new Error("Parallel or verification throughput is below the 1.8x floor");
  }
  if (features.includes("segPagedAsymKV") && !meetsFloor(proof.segPagedSpeedup, 0.98)) {
    throw new Error("SegPaged throughput is below the 0.98x contiguous floor");
  }
}

function meetsFloor(value: number | undefined, floor: number) {
  return value !== undefined && Number.isFinite(value) && value >= floor;
}

export const architecturePrimitives = Object.freeze({
  CoreAttention: "Base attention composition",
  Engram: "External memory lookup",
  Loop: "Fixed recurrent execution",
  Dual: "Dual-path state",
  mHC: "Family-specific residual mixing",
  YOCO: "Cross-layer cache sharing",
  Hybrid: "Family-specific mixed attention",
  Quant: "Packed tensor representation",
});

type Primitive = keyof typeof architecturePrimitives;
interface Layer { index: number; primitive: Primitive }
interface Transition {
  transitionId: string;
  parentState: string;
  depth: number;
  commitBoundary: number;
  action: "skip" | "exit";
}
interface Schedule {
  version: 1;
  mode: "inert";
  layers: readonly Layer[];
  anchors: readonly number[];
  transitions: readonly Transition[];
}

export function scheduleFingerprint(schedule: Schedule): string {
  const { version, mode, layers, anchors, transitions } = schedule;
  return createHash("sha256").update(JSON.stringify([
    version, mode, layers.map(({ index, primitive }) => [index, primitive]), anchors,
    transitions.map(({ transitionId, parentState, depth, commitBoundary, action }) =>
      [transitionId, parentState, depth, commitBoundary, action]),
  ])).digest("hex");
}

export function verifySchedule(schedule: Schedule & { checksum: string }) {
  const { version, mode, layers, anchors, transitions, checksum } = schedule;
  if (version !== 1 || mode !== "inert" || layers.length === 0 || anchors[0] !== 0) {
    throw new Error("Invalid inert schedule header");
  }
  for (const [index, layer] of layers.entries()) {
    if (layer.index !== index || !Object.hasOwn(architecturePrimitives, layer.primitive)) {
      throw new Error("Invalid layer order or architecture primitive");
    }
  }
  let previousAnchor = -1;
  for (const anchor of anchors) {
    if (!isCount(anchor) || anchor >= layers.length || anchor <= previousAnchor) {
      throw new Error("Invalid invariant anchor order");
    }
    previousAnchor = anchor;
  }
  const states = new Map<string, Transition>();
  const parents = new Set<string>();
  for (const transition of transitions) {
    const { transitionId, parentState, depth, commitBoundary, action } = transition;
    const parent = states.get(parentState);
    if (!transitionId.trim() || transitionId === "root" || states.has(transitionId)
        || (parentState !== "root" && !parent) || parents.has(parentState) || parent?.action === "exit"
        || !isCount(commitBoundary) || commitBoundary >= layers.length
        || !isCount(depth) || depth > layers.length || depth <= commitBoundary
        || commitBoundary < (parent?.depth ?? 1) - 1) {
      throw new Error("Invalid or ambiguous adaptive transition");
    }
    if (action === "skip" ? depth <= commitBoundary + 1
      || anchors.some((anchor) => anchor > commitBoundary && anchor < depth)
      : action !== "exit" || depth !== commitBoundary + 1 || previousAnchor > commitBoundary) {
      throw new Error("Adaptive transition would bypass an invariant anchor or has invalid depth");
    }
    states.set(transitionId, transition);
    parents.add(parentState);
  }
  if (checksum !== scheduleFingerprint(schedule)) throw new Error("Schedule checksum mismatch");
  return checksum;
}
