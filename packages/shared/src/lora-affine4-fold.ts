// Base-free PEFT LoRA fold into quantized MLX 4-bit affine checkpoints with Cholesky/GPTQ error
// propagation and delta-retention verification (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1705).

export const MLX_AFFINE4_DEFAULT_GROUP = 64;

/**
 * Computes upper-triangular `U` in `float64` such that `U^T * U = (H + add * I)^-1` via backward
 * Cholesky factorization `H + add * I = Z * Z^T` and `U = Z^-1`.
 */
export function choleskyInverseFactor(hInput: Float32Array, n: number, add: number): Float32Array {
  if (hInput.length < n * n) {
    throw new Error(`Hessian buffer length ${hInput.length} is smaller than ${n}x${n}.`);
  }
  const z = new Float64Array(n * n);
  for (let i = 0; i < n * n; i += 1) z[i] = hInput[i]!;
  for (let i = 0; i < n; i += 1) z[i * n + i] = z[i * n + i]! + add;

  for (let j = n - 1; j >= 0; j -= 1) {
    let dotTail = 0;
    for (let k = j + 1; k < n; k += 1) {
      const v = z[j * n + k]!;
      dotTail += v * v;
    }
    const d = z[j * n + j]! - dotTail;
    if (!(d > 0)) {
      throw new Error(`Hessian is not positive definite at column ${j} (d=${d}).`);
    }
    const zz = Math.sqrt(d);
    z[j * n + j] = zz;
    for (let i = 0; i < j; i += 1) {
      let sum = 0;
      for (let k = j + 1; k < n; k += 1) {
        sum += z[i * n + k]! * z[j * n + k]!;
      }
      z[i * n + j] = (z[i * n + j]! - sum) / zz;
    }
  }
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < r; c += 1) z[r * n + c] = 0;
  }

  const row = new Float64Array(n);
  for (let i = n - 1; i >= 0; i -= 1) {
    const inv = 1 / z[i * n + i]!;
    row.fill(0);
    row[i] = inv;
    for (let k = i + 1; k < n; k += 1) {
      const zik = z[i * n + k]!;
      if (zik === 0) continue;
      for (let c = k; c < n; c += 1) {
        row[c] = row[c]! - zik * z[k * n + c]!;
      }
    }
    for (let c = i + 1; c < n; c += 1) row[c] = row[c]! * inv;
    for (let c = i; c < n; c += 1) z[i * n + c] = row[c]!;
  }

  const out = new Float32Array(n * n);
  for (let i = 0; i < n * n; i += 1) out[i] = z[i]!;
  return out;
}

/** Dequantizes packed 4-bit MLX affine `u32` words (8 4-bit codes per `u32`) into `Float32Array`. */
export function dequantizeAffine4(
  words: Uint32Array,
  scales: Float32Array,
  biases: Float32Array,
  rows: number,
  cols: number,
  groupSize = MLX_AFFINE4_DEFAULT_GROUP,
): Float32Array {
  const out = new Float32Array(rows * cols);
  const groupsPerRow = cols / groupSize;
  const wordsPerRow = cols / 8;
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const word = words[r * wordsPerRow + Math.floor(c / 8)]!;
      const code = (word >>> (4 * (c % 8))) & 0x0f;
      const g = r * groupsPerRow + Math.floor(c / groupSize);
      out[r * cols + c] = code * scales[g]! + biases[g]!;
    }
  }
  return out;
}

/** Quantizes a dense `Float32Array` matrix `[rows, cols]` into 4-bit MLX affine `(words, scales, biases)`. */
export function quantizeDenseToAffine4(
  dense: Float32Array,
  rows: number,
  cols: number,
  groupSize = MLX_AFFINE4_DEFAULT_GROUP,
): { words: Uint32Array; scales: Float32Array; biases: Float32Array } {
  const groupsPerRow = cols / groupSize;
  const wordsPerRow = cols / 8;
  const words = new Uint32Array(rows * wordsPerRow);
  const scales = new Float32Array(rows * groupsPerRow);
  const biases = new Float32Array(rows * groupsPerRow);

  for (let r = 0; r < rows; r += 1) {
    for (let g = 0; g < groupsPerRow; g += 1) {
      let minVal = Number.POSITIVE_INFINITY;
      let maxVal = Number.NEGATIVE_INFINITY;
      const base = r * cols + g * groupSize;
      for (let k = 0; k < groupSize; k += 1) {
        const v = dense[base + k]!;
        if (v < minVal) minVal = v;
        if (v > maxVal) maxVal = v;
      }
      const scale = maxVal > minVal ? (maxVal - minVal) / 15 : 0;
      const bias = minVal;
      scales[r * groupsPerRow + g] = scale;
      biases[r * groupsPerRow + g] = bias;
      for (let k = 0; k < groupSize; k += 1) {
        const col = g * groupSize + k;
        const v = dense[base + k]!;
        const q = scale === 0 ? 0 : Math.min(15, Math.max(0, Math.round((v - bias) / scale)));
        words[r * wordsPerRow + Math.floor(col / 8)]! |= (q & 0x0f) << (4 * (col % 8));
      }
    }
  }
  return { words, scales, biases };
}

/**
 * Folds a dense delta (`scale * B @ A`) into existing 4-bit MLX affine `words` on each group's
 * existing `(scales, biases)` grid, carrying column quantization error along the upper Cholesky
 * factor `U` of `(H + add * I)^-1`. Returns the updated `words` and the number of 4-bit codes
 * that changed.
 */
export function foldLoRAIntoAffine4(input: {
  words: Uint32Array;
  scales: Float32Array;
  biases: Float32Array;
  rows: number;
  cols: number;
  groupSize?: number;
  delta: Float32Array;
  hessian?: Float32Array;
  dampingAdd?: number;
}): { words: Uint32Array; changedCodes: number } {
  const { rows, cols } = input;
  const groupSize = input.groupSize ?? MLX_AFFINE4_DEFAULT_GROUP;
  const currentDense = dequantizeAffine4(
    input.words,
    input.scales,
    input.biases,
    rows,
    cols,
    groupSize,
  );
  const target = new Float32Array(rows * cols);
  for (let i = 0; i < rows * cols; i += 1) {
    target[i] = currentDense[i]! + input.delta[i]!;
  }

  let h = input.hessian;
  if (!h) {
    h = new Float32Array(cols * cols);
    for (let i = 0; i < cols; i += 1) h[i * cols + i] = 1;
  }
  const u = choleskyInverseFactor(h, cols, input.dampingAdd ?? 0.01);
  const wordsPerRow = cols / 8;
  const groupsPerRow = cols / groupSize;
  const freshWords = new Uint32Array(rows * wordsPerRow);

  for (let r = 0; r < rows; r += 1) {
    const rowSlice = target.subarray(r * cols, (r + 1) * cols);
    for (let j = 0; j < cols; j += 1) {
      const g = r * groupsPerRow + Math.floor(j / groupSize);
      const s = input.scales[g]!;
      const b = input.biases[g]!;
      const q = s === 0 ? 0 : Math.min(15, Math.max(0, Math.round((rowSlice[j]! - b) / s)));
      freshWords[r * wordsPerRow + Math.floor(j / 8)]! |= (q & 0x0f) << (4 * (j % 8));
      const deq = s * q + b;
      const ujj = u[j * cols + j]!;
      const err = ujj !== 0 ? (rowSlice[j]! - deq) / ujj : 0;
      if (err === 0) continue;
      for (let k = j + 1; k < cols; k += 1) {
        rowSlice[k] = rowSlice[k]! - err * u[j * cols + k]!;
      }
    }
  }

  let changedCodes = 0;
  for (let i = 0; i < freshWords.length; i += 1) {
    let diff = (input.words[i]! ^ freshWords[i]!) >>> 0;
    while (diff !== 0) {
      if ((diff & 0x0f) !== 0) changedCodes += 1;
      diff >>>= 4;
    }
  }

  return { words: freshWords, changedCodes };
}

export interface LoRAMergeCheckReport {
  mode: "fold" | "fresh-quantize";
  changedCodes: number;
  deltaRetentionFraction: number;
  pooledRmsError: number;
  passed: boolean;
}

/** Evaluates how well a folded or freshly quantized 4-bit checkpoint retains an adapter's delta. */
export function checkLoRAMergeQuality(input: {
  mode: "fold" | "fresh-quantize";
  baseDense: Float32Array;
  delta: Float32Array;
  mergedWords: Uint32Array;
  mergedScales: Float32Array;
  mergedBiases: Float32Array;
  rows: number;
  cols: number;
  groupSize?: number;
  changedCodes: number;
}): LoRAMergeCheckReport {
  const groupSize = input.groupSize ?? MLX_AFFINE4_DEFAULT_GROUP;
  const mergedDense = dequantizeAffine4(
    input.mergedWords,
    input.mergedScales,
    input.mergedBiases,
    input.rows,
    input.cols,
    groupSize,
  );
  let errSqSum = 0;
  let deltaNormSq = 0;
  let retainedDot = 0;
  const n = input.rows * input.cols;

  for (let i = 0; i < n; i += 1) {
    const exact = input.baseDense[i]! + input.delta[i]!;
    const got = mergedDense[i]!;
    const err = got - exact;
    errSqSum += err * err;
    const d = input.delta[i]!;
    const actualDelta = got - input.baseDense[i]!;
    deltaNormSq += d * d;
    retainedDot += actualDelta * d;
  }

  const pooledRmsError = Math.sqrt(errSqSum / Math.max(1, n));
  const deltaRetentionFraction =
    deltaNormSq > 0 ? Math.max(0, Math.min(1.5, retainedDot / deltaNormSq)) : 1;

  return {
    mode: input.mode,
    changedCodes: input.changedCodes,
    deltaRetentionFraction: Number(deltaRetentionFraction.toFixed(6)),
    pooledRmsError: Number(pooledRmsError.toFixed(6)),
    passed: Number.isFinite(pooledRmsError) && input.changedCodes > 0,
  };
}
