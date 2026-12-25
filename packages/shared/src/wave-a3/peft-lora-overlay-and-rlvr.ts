function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason);
}

function digest(value: string) {
  check(typeof value === "string" && /^[0-9a-f]{64}$/u.test(value), "Expected SHA-256 digest");
  return value;
}

function positive(value: number) {
  return Number.isFinite(value) && value > 0;
}

export interface FrozenBase {
  hash: string;
  quantization: string;
  modules: Record<string, readonly [number, number]>; // [output, input]
}

export interface PeftAdapter {
  hash: string;
  baseHash: string;
  peft_type: string;
  r: number;
  lora_alpha: number;
  target_modules: readonly string[];
  merge: boolean;
  requantize: boolean;
  tensors: Record<string, { A: readonly number[]; B: readonly number[] }>;
}

export function admitOverlay(base: FrozenBase, adapter: PeftAdapter) {
  const baseHash = digest(base.hash);
  const adapterHash = digest(adapter.hash);
  check(baseHash === adapter.baseHash && baseHash !== adapterHash, "Checkpoint lineage mismatch");
  check(
    ["oQ", "oQh", "affine4", "affine6", "affine8"].includes(base.quantization),
    "Unsupported MLX base",
  );
  check(
    adapter.peft_type === "LORA" && adapter.merge === false && adapter.requantize === false,
    "Live LoRA required",
  );
  const rank = adapter.r;
  check(
    Number.isSafeInteger(rank) && rank > 0 && positive(adapter.lora_alpha),
    "Invalid LoRA scaling",
  );
  const names = new Set(adapter.target_modules);
  check(
    Array.isArray(adapter.target_modules) &&
      names.size &&
      names.size === adapter.target_modules.length,
    "Invalid LoRA targets",
  );
  const matched = new Set<string>();
  for (const name of names) {
    check(typeof name === "string" && name.trim().length, "Invalid target name");
    const targets = Object.entries(base.modules).filter(
      ([k]) => k === name || k.endsWith("." + name),
    );
    check(targets.length, "Unmatched LoRA target");
    for (const [path, [output, input]] of targets) {
      check(
        Number.isSafeInteger(output) &&
          Number.isSafeInteger(input) &&
          Math.min(output, input) >= rank,
        "Invalid base shape",
      );
      const t = Object.hasOwn(adapter.tensors, path) ? adapter.tensors[path] : undefined;
      check(
        t &&
          t.A.length === 2 &&
          t.B.length === 2 &&
          t.A[0] === rank &&
          t.A[1] === input &&
          t.B[0] === output &&
          t.B[1] === rank,
        "Incompatible LoRA tensors",
      );
      check(!matched.has(path), "Overlapping LoRA targets");
      matched.add(path);
    }
  }
  check(
    matched.size === Object.keys(adapter.tensors).length,
    "Unbound or overlapping LoRA tensors",
  );
  return {
    modelId: baseHash + "/" + adapterHash,
    baseHash,
    adapterHash,
    scale: adapter.lora_alpha / rank,
    disabled: ["DFlash", "VLM-MTP", "expert-offload"] as const,
  };
}

export type Harness = "OpenCode" | "Claude Code" | "Codex";
interface Profile {
  harness: Harness;
  base: FrozenBase;
  adapter: PeftAdapter;
  multiplier: number;
}

export function harnessRegistry(profiles: readonly Profile[]) {
  const routes = new Map<Harness, { modelId: string; scale: number }>();
  for (const p of profiles) {
    check(
      ["OpenCode", "Claude Code", "Codex"].includes(p.harness) && !routes.has(p.harness),
      "Ambiguous harness route",
    );
    const overlay = admitOverlay(p.base, p.adapter);
    const scale = p.multiplier * overlay.scale;
    check(positive(scale), "Invalid profile scale");
    routes.set(p.harness, { modelId: overlay.modelId, scale });
  }
  return (harness: Harness) => {
    const route = routes.get(harness);
    check(route, "Unknown harness profile");
    return { ...route };
  };
}

export interface RlvrTrajectory {
  trajectory: string;
  repository: string;
  checkpoint: string;
  split: "train" | "holdout";
  sanitized: boolean;
  license: string;
}

function exactKeys(input: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  check(input && typeof input === "object" && !Array.isArray(input), `Invalid ${label}`);
  const record = input as Record<string, unknown>;
  check(
    Object.keys(record).length === keys.length && keys.every((key) => Object.hasOwn(record, key)),
    `Invalid ${label} fields`,
  );
  return record;
}

/** Runtime-validate an untrusted RLVR trajectory; unknown fields and bad values fail closed. */
export function parseRlvrTrajectory(input: unknown): RlvrTrajectory {
  const record = exactKeys(input, ["trajectory", "repository", "checkpoint", "split", "sanitized", "license"], "RLVR trajectory");
  check(record.split === "train" || record.split === "holdout", "Invalid trajectory split");
  check(record.sanitized === true && record.license === "Apache-2.0", "Unqualified trajectory provenance");
  return Object.freeze({
    trajectory: digest(record.trajectory as string),
    repository: digest(record.repository as string),
    checkpoint: digest(record.checkpoint as string),
    split: record.split,
    sanitized: true,
    license: "Apache-2.0",
  });
}

export interface AdapterManifest {
  baseHash: string;
  adapterHash: string;
  license: string;
  peft_type: string;
  merge: boolean;
  requantize: boolean;
}

/** Runtime-validate an adapter manifest and bind its digests to the admitted base and adapter. */
export function verifyAdapterManifest(input: unknown, base: FrozenBase, adapter: PeftAdapter) {
  const record = exactKeys(input, ["baseHash", "adapterHash", "license", "peft_type", "merge", "requantize"], "adapter manifest");
  check(record.license === "Apache-2.0" && record.peft_type === "LORA", "Unqualified adapter manifest");
  check(record.merge === false && record.requantize === false, "Live LoRA required");
  check(digest(record.baseHash as string) === base.hash && digest(record.adapterHash as string) === adapter.hash, "Adapter manifest lineage mismatch");
  const overlay = admitOverlay(base, adapter);
  return Object.freeze({ modelId: overlay.modelId, baseHash: overlay.baseHash, adapterHash: overlay.adapterHash, scale: overlay.scale });
}

interface RewardEvidence {
  trajectory: string;
  checkpoint: string;
  verifierReceipt: string;
  method: "executed";
  kind: "binary" | "graded";
  score: number;
}

export class RlvrLedger {
  private rollouts = new Map<string, RlvrTrajectory>();
  private rewards = new Map<string, RewardEvidence>();
  private receipts = new Set<string>();
  private repositories = new Map<string, RlvrTrajectory["split"]>();
  private readonly baseHash: string;
  private readonly maxKl: number;
  private readonly minHoldout: number;
  private candidate?: ReturnType<typeof admitOverlay>;
  private capsule?: string;
  private stage: "collecting" | "candidate" | "qualified" | "promoted" = "collecting";

  constructor(baseHash: string, maxKl: number, minHoldout: number) {
    this.baseHash = digest(baseHash);
    check(
      Number.isFinite(maxKl) && maxKl >= 0 && positive(minHoldout) && minHoldout <= 1,
      "Invalid qualification gates",
    );
    this.maxKl = maxKl;
    this.minHoldout = minHoldout;
  }

  admit(rollout: RlvrTrajectory) {
    const training = rollout.split === "train";
    check(training || rollout.split === "holdout", "Unknown split");
    check(
      training ? this.stage === "collecting" : this.stage === "candidate",
      "Invalid rollout stage",
    );
    check(
      rollout.checkpoint === (training ? this.baseHash : this.candidate?.adapterHash),
      "Wrong rollout checkpoint",
    );
    digest(rollout.trajectory);
    digest(rollout.repository);
    check(rollout.sanitized === true && rollout.license === "Apache-2.0", "Unqualified provenance");
    check(!this.rollouts.has(rollout.trajectory), "Duplicate trajectory");
    const split = this.repositories.get(rollout.repository);
    check(!split || split === rollout.split, "Repository split leakage");
    this.repositories.set(rollout.repository, rollout.split);
    this.rollouts.set(rollout.trajectory, { ...rollout });
  }

  /** The evidence owner resolves the digest from its trusted executed-verifier receipt store. */
  reward(receipt: string, resolve: (id: string) => RewardEvidence | undefined) {
    digest(receipt);
    const evidence = resolve(receipt);
    check(
      evidence?.method === "executed" && evidence.verifierReceipt === receipt,
      "Missing executed reward evidence",
    );
    const rollout = this.rollouts.get(evidence.trajectory);
    check(rollout && evidence.checkpoint === rollout.checkpoint, "Unbound reward");
    check(
      !this.rewards.has(evidence.trajectory) && !this.receipts.has(receipt),
      "Duplicate reward",
    );
    check(evidence.kind === "graded" || evidence.kind === "binary", "Unknown reward type");
    check(
      Number.isFinite(evidence.score) && evidence.score >= 0 && evidence.score <= 1,
      "Invalid graded reward",
    );
    check(evidence.kind !== "binary" || Number.isInteger(evidence.score), "Invalid binary reward");
    this.rewards.set(evidence.trajectory, { ...evidence });
    this.receipts.add(receipt);
  }

  freeze(base: FrozenBase, adapter: PeftAdapter, license: string) {
    check(
      this.stage === "collecting" && this.rollouts.size && this.rewards.size === this.rollouts.size,
      "Incomplete training ledger",
    );
    check(
      base.hash === this.baseHash && license === "Apache-2.0",
      "Invalid adapter lineage or license",
    );
    this.candidate = admitOverlay(base, adapter);
    this.stage = "candidate";
  }

  qualify(evidence: { adapterHash: string; baseHash: string; kl: number; claimCapsule: string }) {
    check(
      this.stage === "candidate" &&
        evidence.adapterHash === this.candidate?.adapterHash &&
        evidence.baseHash === this.baseHash,
      "Wrong qualification lineage",
    );
    check(
      Number.isFinite(evidence.kl) && evidence.kl >= 0 && evidence.kl <= this.maxKl,
      "KL drift exceeds gate",
    );
    const holdouts = [...this.rollouts.values()].filter((r) => r.split === "holdout");
    check(holdouts.length && this.rewards.size === this.rollouts.size, "Incomplete unseen holdout");
    const mean =
      holdouts.reduce((sum, r) => sum + this.rewards.get(r.trajectory)!.score, 0) / holdouts.length;
    check(mean >= this.minHoldout, "Holdout below threshold");
    this.capsule = digest(evidence.claimCapsule);
    this.stage = "qualified";
  }

  promote() {
    check(this.stage === "qualified" && this.candidate, "Overlay requires qualification");
    this.stage = "promoted";
    return { modelId: this.candidate.modelId, claimCapsule: this.capsule, stage: this.stage };
  }
}

/** Validate a PEFT safetensors header against payload length before admitting the overlay. */
export function readLoraTensorShapes(
  header: unknown,
  payloadBytes: number,
): PeftAdapter["tensors"] {
  check(header && typeof header === "object" && !Array.isArray(header), "Invalid tensor header");
  check(Number.isSafeInteger(payloadBytes) && payloadBytes > 0, "Empty tensor payload");
  const ranges: [number, number][] = [];
  const pairs = new Map<string, Partial<Record<"A" | "B", number[]>>>();
  for (const [key, value] of Object.entries(header)) {
    if (key === "__metadata__") continue;
    const match = /^base_model\.model\.(.+)\.lora_([AB])\.weight$/u.exec(key);
    check(match && value && typeof value === "object", "Unsupported LoRA tensor");
    const { dtype, shape, data_offsets: offsets } = value;
    const bytes = dtype === "F32" ? 4 : 2;
    check(
      ["F16", "BF16", "F32"].includes(dtype) &&
        Array.isArray(shape) &&
        shape.length === 2 &&
        shape.every((n) => Number.isSafeInteger(n) && n > 0),
      "Invalid tensor dtype or shape",
    );
    check(
      Array.isArray(offsets) &&
        offsets.length === 2 &&
        offsets.every(Number.isSafeInteger) &&
        offsets[0] >= 0 &&
        offsets[1] <= payloadBytes &&
        offsets[1] - offsets[0] === shape[0] * shape[1] * bytes,
      "Invalid tensor extent",
    );
    ranges.push([offsets[0], offsets[1]]);
    const pair = pairs.get(match[1]!) ?? {};
    pair[match[2] as "A" | "B"] = [...shape];
    pairs.set(match[1]!, pair);
  }
  let end = 0;
  for (const [from, to] of ranges.sort((a, b) => a[0] - b[0])) {
    check(from === end, "Overlapping or missing tensor bytes");
    end = to;
  }
  check(end === payloadBytes, "Unclaimed tensor payload");
  const tensors: PeftAdapter["tensors"] = Object.create(null);
  for (const [name, { A, B }] of pairs) {
    check(A && B, "Incomplete LoRA pair");
    tensors[name] = { A, B };
  }
  return tensors;
}

/** Evaluate base(x) + scale * B(A(x)) while keeping the quantized base output independent. */
export function applyLoraOverlay(
  baseOutput: readonly number[],
  x: readonly number[],
  A: readonly number[][],
  B: readonly number[][],
  scale: number,
) {
  check(
    x.length && A.length && B.length && baseOutput.length === B.length && positive(scale),
    "Invalid forward geometry",
  );
  function product(row: readonly number[], vector: readonly number[]) {
    check(row.length === vector.length, "Invalid matrix width");
    let total = 0;
    for (let i = 0; i < row.length; i++) total += row[i]! * vector[i]!;
    check(Number.isFinite(total), "Invalid matrix product");
    return total;
  }
  const latent = A.map((row) => product(row, x));
  return B.map((row, i) => {
    const value = baseOutput[i]! + scale * product(row, latent);
    check(Number.isFinite(value), "Invalid overlay output");
    return value;
  });
}
