/**
 * Classical ML studio core (specs/model-lab-lifecycle-rows-1614-1616.md, row 1616):
 * in-process logistic regression, ridge regression and lag-feature forecasting
 * over explicit local rows. No Python, no network, no silent coercion.
 * Algorithms outside this audited set report unsupported.
 */
import { z } from "zod";

export const classicalTaskSchema = z.enum(["classification", "regression", "forecasting"]);
export type ClassicalTask = z.infer<typeof classicalTaskSchema>;
export const classicalAlgorithmSchema = z.enum(["logistic-regression", "ridge-regression", "lag-ridge-forecast"]);
export type ClassicalAlgorithm = z.infer<typeof classicalAlgorithmSchema>;

/** The audited task/algorithm pairs the studio may offer; anything else reports unsupported. */
export const CLASSICAL_SUPPORTED_ALGORITHMS: Readonly<Record<ClassicalTask, readonly ClassicalAlgorithm[]>> = {
  classification: ["logistic-regression"],
  regression: ["ridge-regression"],
  forecasting: ["lag-ridge-forecast"],
};
const SUPPORTED = CLASSICAL_SUPPORTED_ALGORITHMS;

export interface ClassicalDataset {
  featureNames: readonly string[];
  targetName: string;
  /** Numeric feature matrix, one row per example. Forecasting uses a single series column. */
  rows: readonly (readonly number[])[];
  targets: readonly number[];
  /** Class labels for classification (parallel to targets as class indexes). */
  classLabels?: readonly string[];
}

export const classicalExportSchema = z.strictObject({
  format: z.literal("orvlet.classical-model"),
  version: z.literal(1),
  task: classicalTaskSchema,
  algorithm: classicalAlgorithmSchema,
  featureNames: z.array(z.string().min(1)).min(1),
  targetName: z.string().min(1),
  classLabels: z.array(z.string().min(1)).nullable(),
  means: z.array(z.number().finite()),
  scales: z.array(z.number().finite().positive()),
  /** One weight row per class (classification) or a single row (regression/forecasting). */
  weights: z.array(z.array(z.number().finite())).min(1),
  intercepts: z.array(z.number().finite()).min(1),
  seed: z.number().int().nonnegative(),
  lags: z.number().int().positive().nullable(),
  seasonLength: z.number().int().positive().nullable(),
  trainSHA256: z.string().regex(/^[0-9a-f]{64}$/u),
  testSHA256: z.string().regex(/^[0-9a-f]{64}$/u),
});
export type ClassicalExport = z.infer<typeof classicalExportSchema>;

export type ClassicalTrainResult =
  | {
      status: "trained";
      artifact: ClassicalExport;
      metrics: Readonly<Record<string, number>>;
      modelCard: string;
    }
  | { status: "refused"; reason: string };

// Pure SHA-256 (FIPS 180-4). This barrel is shared by Main, the sandboxed preload and the
// renderer, so it must never import node:crypto: a sandboxed preload cannot load it and the
// whole window fails to mount. Pinned against Node's crypto in the lifecycle tests.
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

export function classicalSha256Hex(text: string): string {
  const rotr = (x: number, n: number) => ((x >>> n) | (x << (32 - n))) >>> 0;
  const bytes = new TextEncoder().encode(text);
  const bitLength = bytes.length * 8;
  const paddedLength = (((bytes.length + 8) >> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 4, bitLength >>> 0);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 4294967296));
  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = Array.from({ length: 64 }, () => 0);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = (rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3)) >>> 0;
      const s1 = (rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10)) >>> 0;
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < 64; i += 1) {
      const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (hh + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (s0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0]! + a) >>> 0; h[1] = (h[1]! + b) >>> 0; h[2] = (h[2]! + c) >>> 0; h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0; h[5] = (h[5]! + f) >>> 0; h[6] = (h[6]! + g) >>> 0; h[7] = (h[7]! + hh) >>> 0;
  }
  return h.map((value) => value.toString(16).padStart(8, "0")).join("");
}

function hashRows(rows: readonly (readonly number[])[], targets: readonly number[]): string {
  return classicalSha256Hex(JSON.stringify({ rows, targets }));
}

/** Deterministic PRNG so splits and training are reproducible from the seed. */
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

function solveLinearSystem(matrix: number[][], vector: number[]): number[] | null {
  const n = vector.length;
  const a = matrix.map((row, i) => [...row, vector[i]!]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    for (let row = col + 1; row < n; row += 1) {
      if (Math.abs(a[row]![col]!) > Math.abs(a[pivot]![col]!)) pivot = row;
    }
    if (Math.abs(a[pivot]![col]!) < 1e-12) return null;
    [a[col], a[pivot]] = [a[pivot]!, a[col]!];
    for (let row = 0; row < n; row += 1) {
      if (row === col) continue;
      const factor = a[row]![col]! / a[col]![col]!;
      for (let k = col; k <= n; k += 1) a[row]![k]! -= factor * a[col]![k]!;
    }
  }
  return a.map((row, i) => row[n]! / row[i]!);
}

function fitRidge(x: readonly (readonly number[])[], y: readonly number[], lambda: number): number[] | null {
  const d = x[0]!.length + 1;
  const xtx = Array.from({ length: d }, () => Array.from({ length: d }, () => 0));
  const xty = Array.from({ length: d }, () => 0);
  for (let i = 0; i < x.length; i += 1) {
    const row = [1, ...x[i]!];
    for (let r = 0; r < d; r += 1) {
      xty[r]! += row[r]! * y[i]!;
      for (let c = 0; c < d; c += 1) xtx[r]![c]! += row[r]! * row[c]!;
    }
  }
  for (let i = 1; i < d; i += 1) xtx[i]![i]! += lambda;
  return solveLinearSystem(xtx, xty);
}

const sigmoid = (v: number) => 1 / (1 + Math.exp(-v));

function fitLogisticBinary(
  x: readonly (readonly number[])[], y: readonly number[], seed: number,
): { weights: number[]; intercept: number } {
  const random = mulberry32(seed);
  const d = x[0]!.length;
  const weights = Array.from({ length: d }, () => (random() - 0.5) * 0.02);
  let intercept = 0;
  const learningRate = 0.1;
  for (let epoch = 0; epoch < 300; epoch += 1) {
    const gradW = Array.from({ length: d }, () => 0);
    let gradB = 0;
    for (let i = 0; i < x.length; i += 1) {
      const z = intercept + x[i]!.reduce((sum, v, j) => sum + v * weights[j]!, 0);
      const error = sigmoid(z) - y[i]!;
      gradB += error;
      for (let j = 0; j < d; j += 1) gradW[j]! += error * x[i]![j]!;
    }
    for (let j = 0; j < d; j += 1) weights[j]! -= (learningRate * gradW[j]!) / x.length;
    intercept -= (learningRate * gradB) / x.length;
  }
  return { weights, intercept };
}

export function trainClassicalModel(input: {
  task: ClassicalTask;
  algorithm: ClassicalAlgorithm;
  dataset: ClassicalDataset;
  seed?: number;
  testFraction?: number;
  lags?: number;
  seasonLength?: number;
}): ClassicalTrainResult {
  const { task, algorithm, dataset } = input;
  const seed = input.seed ?? 42;
  const testFraction = input.testFraction ?? 0.25;
  if (!SUPPORTED[task].includes(algorithm)) {
    return { status: "refused", reason: `Unsupported task/algorithm pair: ${task}/${algorithm}.` };
  }
  if (dataset.featureNames.includes(dataset.targetName)) {
    return { status: "refused", reason: "Leakage guard: the target column is also listed as a feature." };
  }
  if (dataset.rows.length < 8 || dataset.rows.length !== dataset.targets.length) {
    return { status: "refused", reason: "Dataset needs at least 8 rows with one target per row." };
  }
  if (dataset.rows.some((row) => row.length !== dataset.featureNames.length || row.some((v) => !Number.isFinite(v)))
    || dataset.targets.some((v) => !Number.isFinite(v))) {
    return { status: "refused", reason: "Non-numeric or missing values are refused, never coerced." };
  }

  // Forecasting: build lag features from the target series itself, split in time order.
  let rows = dataset.rows;
  let targets = dataset.targets;
  let featureNames: readonly string[] = dataset.featureNames;
  let lags: number | null = null;
  let seasonLength: number | null = null;
  if (task === "forecasting") {
    lags = input.lags ?? 3;
    seasonLength = input.seasonLength ?? lags;
    if (dataset.targets.length < lags + 8) {
      return { status: "refused", reason: "Forecasting series is too short for the requested lags." };
    }
    rows = [];
    targets = [];
    for (let i = lags; i < dataset.targets.length; i += 1) {
      (rows as number[][]).push(Array.from({ length: lags }, (_, k) => dataset.targets[i - 1 - k]!));
      (targets as number[]).push(dataset.targets[i]!);
    }
    featureNames = Array.from({ length: lags }, (_, k) => `lag${k + 1}`);
  }

  const order = rows.map((_, i) => i);
  if (task !== "forecasting") {
    const random = mulberry32(seed);
    for (let i = order.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      [order[i], order[j]] = [order[j]!, order[i]!];
    }
  }
  const testCount = Math.max(1, Math.floor(rows.length * testFraction));
  // Time-ordered forecasting holds out the tail; other tasks hold out the shuffled head.
  const testIdx = new Set(task === "forecasting" ? order.slice(order.length - testCount) : order.slice(0, testCount));
  const trainRows: number[][] = []; const trainY: number[] = [];
  const testRows: number[][] = []; const testY: number[] = [];
  const seenTrain = new Set<string>();
  for (let i = 0; i < rows.length; i += 1) {
    const key = JSON.stringify([rows[i], targets[i]]);
    if (testIdx.has(i)) { testRows.push([...rows[i]!]); testY.push(targets[i]!); }
    else { trainRows.push([...rows[i]!]); trainY.push(targets[i]!); seenTrain.add(key); }
  }
  if (testRows.some((row, i) => seenTrain.has(JSON.stringify([row, testY[i]])))) {
    return { status: "refused", reason: "Leakage guard: an exact duplicate row straddles the train/test split." };
  }

  // Standardization fit on the training split only.
  const d = featureNames.length;
  const means = Array.from({ length: d }, (_, j) => trainRows.reduce((s, r) => s + r[j]!, 0) / trainRows.length);
  const scales = Array.from({ length: d }, (_, j) => {
    const variance = trainRows.reduce((s, r) => s + (r[j]! - means[j]!) ** 2, 0) / trainRows.length;
    return Math.sqrt(variance) || 1;
  });
  const scale = (inputRows: readonly (readonly number[])[]) =>
    inputRows.map((row) => row.map((v, j) => (v - means[j]!) / scales[j]!));
  const trainX = scale(trainRows);
  const testX = scale(testRows);

  let weights: number[][] = [];
  let intercepts: number[] = [];
  let classLabels: string[] | null = null;
  const metrics: Record<string, number> = {};

  if (task === "classification") {
    const classes = [...new Set(trainY)].sort((a, b) => a - b);
    if (classes.length < 2) return { status: "refused", reason: "Classification needs at least two classes." };
    classLabels = classes.map((c) => dataset.classLabels?.[c] ?? String(c));
    for (const cls of classes) {
      const fit = fitLogisticBinary(trainX, trainY.map((y) => (y === cls ? 1 : 0)), seed + cls);
      weights.push(fit.weights); intercepts.push(fit.intercept);
    }
    let correct = 0; let logLoss = 0;
    for (let i = 0; i < testX.length; i += 1) {
      const scores = classes.map((_, k) => sigmoid(intercepts[k]! + testX[i]!.reduce((s, v, j) => s + v * weights[k]![j]!, 0)));
      const predicted = classes[scores.indexOf(Math.max(...scores))]!;
      if (predicted === testY[i]) correct += 1;
      const pTrue = Math.min(1 - 1e-9, Math.max(1e-9, scores[classes.indexOf(testY[i]!)]!));
      logLoss -= Math.log(pTrue);
    }
    metrics.accuracy = correct / testX.length;
    metrics.logLoss = logLoss / testX.length;
  } else {
    const fit = fitRidge(trainX, trainY, 0.01);
    if (!fit) return { status: "refused", reason: "Ridge system is singular for this dataset." };
    intercepts = [fit[0]!]; weights = [fit.slice(1)];
    const predictRow = (row: readonly number[]) => intercepts[0]! + row.reduce((s, v, j) => s + v * weights[0]![j]!, 0);
    const errors = testX.map((row, i) => predictRow(row) - testY[i]!);
    const meanY = testY.reduce((s, v) => s + v, 0) / testY.length;
    const ssRes = errors.reduce((s, e) => s + e * e, 0);
    const ssTot = testY.reduce((s, v) => s + (v - meanY) ** 2, 0);
    metrics.rmse = Math.sqrt(ssRes / testY.length);
    metrics.mae = errors.reduce((s, e) => s + Math.abs(e), 0) / testY.length;
    metrics.r2 = ssTot === 0 ? 0 : 1 - ssRes / ssTot;
    if (task === "forecasting" && seasonLength) {
      // Seasonal-naive baseline on the same held-out tail, reported for honest comparison.
      const series = dataset.targets;
      const tailStart = series.length - testRows.length;
      let naiveError = 0;
      for (let i = 0; i < testRows.length; i += 1) {
        naiveError += Math.abs(series[tailStart + i - seasonLength]! - testY[i]!);
      }
      metrics.seasonalNaiveMae = naiveError / testRows.length;
    }
  }

  const artifact: ClassicalExport = {
    format: "orvlet.classical-model", version: 1, task, algorithm,
    featureNames: [...featureNames], targetName: dataset.targetName,
    classLabels, means, scales, weights, intercepts, seed, lags, seasonLength,
    trainSHA256: hashRows(trainRows, trainY), testSHA256: hashRows(testRows, testY),
  };
  const parsed = classicalExportSchema.safeParse(artifact);
  if (!parsed.success) return { status: "refused", reason: "Trained artifact failed export validation." };
  const modelCard = [
    `# Model card — ${algorithm} (${task})`,
    `Target: ${dataset.targetName}. Features: ${featureNames.join(", ")}.`,
    `Rows: ${trainRows.length} train / ${testRows.length} held-out. Seed: ${seed}.`,
    `Held-out metrics: ${Object.entries(metrics).map(([k, v]) => `${k}=${v.toFixed(4)}`).join(", ")}.`,
    "Limitations: linear model over numeric features only; preprocessing is standardization fit on the training split; not validated beyond the supplied data.",
  ].join("\n");
  return { status: "trained", artifact: parsed.data, metrics, modelCard };
}

export type ClassicalCsvParseResult =
  | { status: "parsed"; dataset: ClassicalDataset; columns: readonly string[] }
  | { status: "refused"; reason: string };

const MAX_CSV_ROWS = 10_000;

/**
 * Parse studio CSV fail-closed: a header row, comma-separated cells (no
 * quoted commas), numeric feature cells only. A non-numeric target column
 * becomes class labels (targets are label indexes, in first-seen order);
 * an empty or non-numeric feature cell refuses the whole parse instead of
 * being coerced or dropped silently.
 */
export function parseClassicalCsv(text: string, targetName: string): ClassicalCsvParseResult {
  const lines = text.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length < 2) return { status: "refused", reason: "CSV needs a header row and at least one data row." };
  if (lines.length - 1 > MAX_CSV_ROWS) return { status: "refused", reason: `CSV is limited to ${MAX_CSV_ROWS} data rows.` };
  const columns = lines[0]!.split(",").map((cell) => cell.trim());
  if (columns.some((c) => c.length === 0) || new Set(columns).size !== columns.length) {
    return { status: "refused", reason: "CSV header cells must be non-empty and unique." };
  }
  const targetIndex = columns.indexOf(targetName);
  if (targetIndex === -1) return { status: "refused", reason: `Target column "${targetName}" is not in the header.` };
  const featureNames = columns.filter((_, i) => i !== targetIndex);
  if (featureNames.length === 0) return { status: "refused", reason: "CSV needs at least one feature column besides the target." };
  const rows: number[][] = [];
  const targets: number[] = [];
  const classLabels: string[] = [];
  let numericTarget = true;
  for (let lineIndex = 1; lineIndex < lines.length; lineIndex += 1) {
    const cells = lines[lineIndex]!.split(",").map((cell) => cell.trim());
    if (cells.length !== columns.length) {
      return { status: "refused", reason: `Row ${lineIndex + 1} has ${cells.length} cells; the header has ${columns.length}.` };
    }
    if (cells.some((c) => c.length === 0)) {
      return { status: "refused", reason: `Row ${lineIndex + 1} has an empty cell; missing values are refused, never coerced.` };
    }
    const features: number[] = [];
    for (let i = 0; i < columns.length; i += 1) {
      if (i === targetIndex) continue;
      const value = Number(cells[i]);
      if (!Number.isFinite(value)) {
        return { status: "refused", reason: `Feature "${columns[i]}" is not numeric in row ${lineIndex + 1}; only numeric features are supported.` };
      }
      features.push(value);
    }
    const rawTarget = cells[targetIndex]!;
    const numeric = Number(rawTarget);
    if (numericTarget && Number.isFinite(numeric)) {
      targets.push(numeric);
    } else {
      if (numericTarget && targets.length > 0) {
        // A later non-numeric target would silently change earlier numeric targets; refuse instead.
        return { status: "refused", reason: `Target mixes numeric and label values (row ${lineIndex + 1}); use one kind.` };
      }
      numericTarget = false;
      let labelIndex = classLabels.indexOf(rawTarget);
      if (labelIndex === -1) { classLabels.push(rawTarget); labelIndex = classLabels.length - 1; }
      targets.push(labelIndex);
    }
    rows.push(features);
  }
  return {
    status: "parsed",
    columns,
    dataset: { featureNames, targetName, rows, targets, ...(numericTarget ? {} : { classLabels }) },
  };
}

export interface ClassicalEvaluation {
  metricName: string;
  metricDirection: "lower" | "higher";
  value: number;
}

/**
 * Evaluate a reloaded export artifact on a caller-supplied held-out set
 * (row 1614 monitoring/gate input). Classification reports accuracy
 * (higher); regression and forecasting report RMSE (lower), where
 * forecasting rows are caller-built lag features matching the artifact.
 * An empty, mismatched or non-finite set returns null (missing), never zero.
 */
export function evaluateClassicalOnSet(
  artifact: ClassicalExport,
  rows: readonly (readonly number[])[],
  targets: readonly number[],
): ClassicalEvaluation | null {
  if (rows.length === 0 || rows.length !== targets.length || targets.some((v) => !Number.isFinite(v))) return null;
  let correct = 0;
  let squaredError = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const predicted = predictClassical(artifact, rows[i]!);
    if (predicted === null) return null;
    if (artifact.task === "classification") {
      if (predicted === targets[i]) correct += 1;
    } else {
      squaredError += (predicted - targets[i]!) ** 2;
    }
  }
  return artifact.task === "classification"
    ? { metricName: "accuracy", metricDirection: "higher", value: correct / rows.length }
    : { metricName: "rmse", metricDirection: "lower", value: Math.sqrt(squaredError / rows.length) };
}

/** Predict from a reloaded export artifact. Classification returns the class label index. */
export function predictClassical(artifact: ClassicalExport, features: readonly number[]): number | null {
  if (features.length !== artifact.featureNames.length || features.some((v) => !Number.isFinite(v))) return null;
  const scaled = features.map((v, j) => (v - artifact.means[j]!) / artifact.scales[j]!);
  const scores = artifact.weights.map((w, k) => artifact.intercepts[k]! + scaled.reduce((s, v, j) => s + v * w[j]!, 0));
  if (artifact.task === "classification") {
    const probs = scores.map(sigmoid);
    return probs.indexOf(Math.max(...probs));
  }
  return scores[0]!;
}
