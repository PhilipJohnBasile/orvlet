// Pure-CPU reference twin of scripts/foundry/attention_backward_selftest.py (rows 3443-3445,
// specs/model-foundry.md "Real-hardware CUDA guards"). Reproduces the startup guard's three
// checks in float64 with BF16-rounded inputs: exact 0.0 cross-document weights under a packed
// causal block-diagonal mask, finite reference gradients, and fused-equivalent versus math-path
// backward parity. This is a development-time contract check only: it touches no GPU and its
// reports always carry device "cpu-reference" and liveHardwareVerified false, so a passing
// result is never sm_89 or Metal evidence.
export interface FlashAttnBackwardParityReport {
  readonly schema: "orvlet.model_foundry.flash_attn_backward_parity.v1";
  readonly device: "cpu-reference";
  readonly liveHardwareVerified: false;
  readonly docLengths: readonly number[];
  readonly heads: number;
  readonly headDim: number;
  readonly tolerance: number;
  readonly bf16Supported: true;
  readonly crossDocWeightCount: number;
  readonly maxCrossDocWeight: number;
  readonly crossDocExactZero: boolean;
  readonly reference: {
    readonly finite: boolean;
    readonly maxGradAbs: number;
  };
  readonly fused: {
    readonly finite: boolean;
    readonly maxOutAbsErr: number;
    readonly maxGradRelErr: number;
    readonly parity: boolean;
  };
  readonly safePath: "fused" | "math";
  readonly pass: boolean;
}

export interface FlashAttnBackwardResult {
  readonly out: readonly (readonly (readonly number[])[])[];
  readonly weights: readonly (readonly (readonly number[])[])[];
  readonly grads: {
    readonly q: readonly (readonly (readonly number[])[])[];
    readonly k: readonly (readonly (readonly number[])[])[];
    readonly v: readonly (readonly (readonly number[])[])[];
  };
}

const DEFAULT_TOLERANCE = 0.05;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const bf16View = new DataView(new ArrayBuffer(4));

/** Rounds a float64 value to BF16 precision (7 mantissa bits), as a BF16 tensor would store it. */
export function roundToBf16(value: number): number {
  bf16View.setFloat32(0, value);
  bf16View.setUint32(0, bf16View.getUint32(0) & 0xffff0000);
  return bf16View.getFloat32(0);
}

function docIdsFor(docLengths: readonly number[]): number[] {
  const ids: number[] = [];
  docLengths.forEach((len, docIdx) => {
    for (let pos = 0; pos < len; pos += 1) ids.push(docIdx);
  });
  return ids;
}

function validateInputs(
  q: readonly (readonly (readonly number[])[])[],
  k: readonly (readonly (readonly number[])[])[],
  v: readonly (readonly (readonly number[])[])[],
  docLengths: readonly number[],
): void {
  if (docLengths.length === 0 || docLengths.some((len) => !Number.isInteger(len) || len < 1)) {
    throw new RangeError("docLengths must be a non-empty list of positive integers");
  }
  const seq = docLengths.reduce((sum, len) => sum + len, 0);
  const headDim = q[0]?.[0]?.length ?? 0;
  if (q.length === 0 || headDim === 0) throw new RangeError("q must be a non-empty [heads][seq][dim] tensor");
  for (const tensor of [q, k, v]) {
    if (tensor.length !== q.length) throw new RangeError("q, k and v must share the same head count");
    for (const head of tensor) {
      if (head.length !== seq) throw new RangeError("each head must have one row per packed token");
      for (const row of head) {
        if (row.length !== headDim) throw new RangeError("q, k and v must share the same head dimension");
      }
    }
  }
}

/**
 * One forward + backward step of causal block-diagonal attention for loss = mean(out^2).
 * Masked (cross-document or future) logits are -inf, so their softmax weights are exactly 0.0
 * and their gradient contributions are exactly 0.0. With roundWeightsToBf16 the attention
 * weights and output are BF16-rounded before the backward pass, simulating a fused kernel's
 * stored precision; otherwise the full float64 math path is used.
 */
export function runFlashAttnBackward(params: {
  q: readonly (readonly (readonly number[])[])[];
  k: readonly (readonly (readonly number[])[])[];
  v: readonly (readonly (readonly number[])[])[];
  docLengths: readonly number[];
  roundWeightsToBf16?: boolean;
}): FlashAttnBackwardResult {
  const { q, k, v, docLengths } = params;
  validateInputs(q, k, v, docLengths);
  const round = params.roundWeightsToBf16 === true;
  const docIds = docIdsFor(docLengths);
  const seq = docIds.length;
  const headDim = q[0]![0]!.length;
  const scale = 1 / Math.sqrt(headDim);
  const out: number[][][] = [];
  const weights: number[][][] = [];
  const gradQ: number[][][] = [];
  const gradK: number[][][] = [];
  const gradV: number[][][] = [];

  for (let h = 0; h < q.length; h += 1) {
    const headOut: number[][] = [];
    const headWeights: number[][] = [];
    const headGradQ: number[][] = [];
    const headGradK: number[][] = [];
    for (let i = 0; i < seq; i += 1) {
      const row: number[] = [];
      for (let j = 0; j < seq; j += 1) {
        if (j > i || docIds[i] !== docIds[j]) {
          row.push(Number.NEGATIVE_INFINITY);
          continue;
        }
        let dot = 0;
        for (let d = 0; d < headDim; d += 1) dot += q[h]![i]![d]! * k[h]![j]![d]!;
        row.push(dot * scale);
      }
      headWeights.push(row);
    }
    // Stable softmax; masked entries stay exactly 0.0.
    const probs: number[][] = [];
    for (let i = 0; i < seq; i += 1) {
      const maxLogit = Math.max(...headWeights[i]!.filter(Number.isFinite));
      let denom = 0;
      const row: number[] = [];
      for (let j = 0; j < seq; j += 1) {
        const weight = Number.isFinite(headWeights[i]![j]!) ? Math.exp(headWeights[i]![j]! - maxLogit) : 0;
        row.push(weight);
        denom += weight;
      }
      probs.push(row.map((weight) => (round ? roundToBf16(weight / denom) : weight / denom)));
    }
    for (let i = 0; i < seq; i += 1) {
      const row: number[] = [];
      for (let d = 0; d < headDim; d += 1) {
        let acc = 0;
        for (let j = 0; j < seq; j += 1) acc += probs[i]![j]! * v[h]![j]![d]!;
        row.push(round ? roundToBf16(acc) : acc);
      }
      headOut.push(row);
    }
    // Backward through loss = mean(out^2): dOut = 2 * out / (heads * seq * dim).
    const dOutScale = 2 / (q.length * seq * headDim);
    const dOut: number[][] = headOut.map((row) => row.map((value) => value * dOutScale));
    const dV: number[][] = Array.from({ length: seq }, () => Array<number>(headDim).fill(0));
    for (let i = 0; i < seq; i += 1) {
      for (let j = 0; j < seq; j += 1) {
        for (let d = 0; d < headDim; d += 1) dV[j]![d]! += probs[i]![j]! * dOut[i]![d]!;
      }
    }
    const dLogits: number[][] = [];
    for (let i = 0; i < seq; i += 1) {
      let rowDot = 0;
      const dP: number[] = [];
      for (let j = 0; j < seq; j += 1) {
        let acc = 0;
        for (let d = 0; d < headDim; d += 1) acc += dOut[i]![d]! * v[h]![j]![d]!;
        dP.push(acc);
        rowDot += probs[i]![j]! * acc;
      }
      dLogits.push(
        probs[i]!.map((weight, j) => (Number.isFinite(headWeights[i]![j]!) ? weight * (dP[j]! - rowDot) : 0)),
      );
    }
    for (let i = 0; i < seq; i += 1) {
      const row: number[] = [];
      for (let d = 0; d < headDim; d += 1) {
        let acc = 0;
        for (let j = 0; j < seq; j += 1) acc += dLogits[i]![j]! * k[h]![j]![d]!;
        row.push(acc * scale);
      }
      headGradQ.push(row);
    }
    for (let j = 0; j < seq; j += 1) {
      const row: number[] = [];
      for (let d = 0; d < headDim; d += 1) {
        let acc = 0;
        for (let i = 0; i < seq; i += 1) acc += dLogits[i]![j]! * q[h]![i]![d]!;
        row.push(acc * scale);
      }
      headGradK.push(row);
    }
    out.push(headOut);
    weights.push(probs);
    gradQ.push(headGradQ);
    gradK.push(headGradK);
    gradV.push(dV);
  }
  return { out, weights, grads: { q: gradQ, k: gradK, v: gradV } };
}

function isFiniteTensor(tensor: readonly (readonly (readonly number[])[])[]): boolean {
  return tensor.every((head) => head.every((row) => row.every(Number.isFinite)));
}

function maxAbsTensor(tensor: readonly (readonly (readonly number[])[])[]): number {
  let max = 0;
  for (const head of tensor) for (const row of head) for (const value of row) max = Math.max(max, Math.abs(value));
  return max;
}

function maxAbsDiff(
  a: readonly (readonly (readonly number[])[])[],
  b: readonly (readonly (readonly number[])[])[],
): number {
  let max = 0;
  for (let h = 0; h < a.length; h += 1) {
    for (let i = 0; i < a[h]!.length; i += 1) {
      for (let d = 0; d < a[h]![i]!.length; d += 1) {
        max = Math.max(max, Math.abs(a[h]![i]![d]! - b[h]![i]![d]!));
      }
    }
  }
  return max;
}

function maxGradRelErr(
  fused: FlashAttnBackwardResult,
  reference: FlashAttnBackwardResult,
): number {
  let max = 0;
  for (const key of ["q", "k", "v"] as const) {
    const denom = maxAbsTensor(reference.grads[key]) + 1e-6;
    max = Math.max(max, maxAbsDiff(fused.grads[key], reference.grads[key]) / denom);
  }
  return max;
}

/** Picks the safe attention path: fused only when finite and within tolerance of the math path. */
export function decideFlashAttnSafePath(params: {
  finite: boolean;
  maxOutAbsErr: number;
  maxGradRelErr: number;
  tolerance?: number;
}): "fused" | "math" {
  const tolerance = params.tolerance ?? DEFAULT_TOLERANCE;
  return params.finite && params.maxOutAbsErr <= tolerance && params.maxGradRelErr <= tolerance
    ? "fused"
    : "math";
}

/**
 * CPU-reference version of the startup self-test: deterministic BF16-rounded inputs over the
 * foundry's sample document lengths, math path versus fused-equivalent path. Never touches a
 * GPU; see the module header for the evidence boundary.
 */
export function evaluateFlashAttnBackwardParity(params: {
  docLengths?: readonly number[];
  heads?: number;
  headDim?: number;
  seed?: number;
  tolerance?: number;
} = {}): FlashAttnBackwardParityReport {
  const docLengths = params.docLengths ?? [6, 5, 7];
  const heads = params.heads ?? 4;
  const headDim = params.headDim ?? 32;
  const tolerance = params.tolerance ?? DEFAULT_TOLERANCE;
  if (!Number.isInteger(heads) || heads < 1 || !Number.isInteger(headDim) || headDim < 1) {
    throw new RangeError("heads and headDim must be positive integers");
  }
  const seq = docLengths.reduce((sum, len) => sum + len, 0);
  const rng = mulberry32(params.seed ?? 20261211);
  const makeTensor = (): number[][][] =>
    Array.from({ length: heads }, () =>
      Array.from({ length: seq }, () =>
        Array.from({ length: headDim }, () => roundToBf16((rng() * 2 - 1) * 0.5)),
      ),
    );
  const q = makeTensor();
  const k = makeTensor();
  const v = makeTensor();

  const reference = runFlashAttnBackward({ q, k, v, docLengths });
  const fused = runFlashAttnBackward({ q, k, v, docLengths, roundWeightsToBf16: true });

  const docIds = docIdsFor(docLengths);
  let crossDocWeightCount = 0;
  let maxCrossDocWeight = 0;
  for (let h = 0; h < heads; h += 1) {
    for (let i = 0; i < seq; i += 1) {
      for (let j = 0; j < seq; j += 1) {
        if (j > i || docIds[i] !== docIds[j]) {
          crossDocWeightCount += 1;
          maxCrossDocWeight = Math.max(maxCrossDocWeight, Math.abs(reference.weights[h]![i]![j]!));
        }
      }
    }
  }
  const referenceFinite =
    isFiniteTensor(reference.out) &&
    isFiniteTensor(reference.grads.q) &&
    isFiniteTensor(reference.grads.k) &&
    isFiniteTensor(reference.grads.v);
  const fusedFinite =
    isFiniteTensor(fused.out) &&
    isFiniteTensor(fused.grads.q) &&
    isFiniteTensor(fused.grads.k) &&
    isFiniteTensor(fused.grads.v);
  const maxOutAbsErr = maxAbsDiff(fused.out, reference.out);
  const gradRelErr = maxGradRelErr(fused, reference);
  const parity = decideFlashAttnSafePath({
    finite: fusedFinite,
    maxOutAbsErr,
    maxGradRelErr: gradRelErr,
    tolerance,
  }) === "fused";
  const crossDocExactZero = crossDocWeightCount > 0 && maxCrossDocWeight === 0;
  return {
    schema: "orvlet.model_foundry.flash_attn_backward_parity.v1",
    device: "cpu-reference",
    liveHardwareVerified: false,
    docLengths: [...docLengths],
    heads,
    headDim,
    tolerance,
    bf16Supported: true,
    crossDocWeightCount,
    maxCrossDocWeight,
    crossDocExactZero,
    reference: {
      finite: referenceFinite,
      maxGradAbs: Math.max(
        maxAbsTensor(reference.grads.q),
        maxAbsTensor(reference.grads.k),
        maxAbsTensor(reference.grads.v),
      ),
    },
    fused: {
      finite: fusedFinite,
      maxOutAbsErr,
      maxGradRelErr: gradRelErr,
      parity,
    },
    safePath: parity ? "fused" : "math",
    pass: crossDocExactZero && referenceFinite,
  };
}
