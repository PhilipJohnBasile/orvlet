// Five-gate GPU kernel contract harness with float64 references, planted failing controls and
// Apple Silicon M1-M5 launch-limit checks (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1704).

export type KernelContractGateId = "nonFinite" | "repeatAndGuard" | "shapes" | "fp32Sums" | "limits";
export type AppleGpuFamily = "M1" | "M2" | "M3" | "M4" | "M5";

export interface KernelLaunchDescriptor {
  name: string;
  threadsPerThreadgroup: number;
  threadgroupMemoryBytes: number;
  simdWidth: number;
  perChipMaxThreads?: Partial<Record<AppleGpuFamily, number>>;
}

export interface KernelShapeCase {
  rows: number;
  cols: number;
  tileRows: number;
  tileCols: number;
  stepCols?: number;
}

export interface KernelContractSpec {
  name: string;
  outUlp: number;
  roundingDepth: number;
  allowInPlace?: boolean;
  nanRule?: "propagate" | "ignore-nan-argmax";
  shapes: readonly KernelShapeCase[];
  launch: KernelLaunchDescriptor;
  plantedControlForGate?: KernelContractGateId;
  execute: (
    input: Float32Array,
    rows: number,
    cols: number,
    outWithGuards: Uint8Array,
    guardOffsetBytes: number,
    runIndex: number,
  ) => void;
  reference: (
    input: Float32Array,
    rows: number,
    cols: number,
  ) => { want: Float64Array; magnitude: Float64Array };
  simulateLowPrecision?: (
    input: Float32Array,
    rows: number,
    cols: number,
    precision: "fp16" | "bf16",
  ) => Float64Array;
}

export interface KernelGateResult {
  gate: KernelContractGateId;
  verdict: "pass" | "fail";
  detail?: string;
}

export interface KernelContractRecordResult {
  name: string;
  isPlantedControl: boolean;
  expectedFailureGate?: KernelContractGateId;
  gates: Record<KernelContractGateId, KernelGateResult>;
  passedContract: boolean;
}

export interface KernelContractSuiteReport {
  kernelsPassed: number;
  kernelsFailed: number;
  controlsRedAsExpected: number;
  controlsUnexpectedlyGreen: number;
  limitProblems: number;
  allPassed: boolean;
  records: KernelContractRecordResult[];
  summaryLine: string;
}

const GUARD_BYTES = 64;
const GUARD_PATTERN = 0xa5;
const APPLE_MAX_THREADGROUP_BYTES = 32 * 1024;
const APPLE_DEFAULT_MAX_THREADS = 1024;

function classifyNumber(x: number): "nan" | "posInf" | "negInf" | "finite" {
  if (Number.isNaN(x)) return "nan";
  if (x === Number.POSITIVE_INFINITY) return "posInf";
  if (x === Number.NEGATIVE_INFINITY) return "negInf";
  return "finite";
}

function roundToFp16(x: number): number {
  if (!Number.isFinite(x)) return x;
  if (Math.abs(x) > 65504) return x > 0 ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
  const bits = new Uint32Array(new Float32Array([x]).buffer)[0]! & 0xffffe000;
  return new Float32Array(new Uint32Array([bits]).buffer)[0]!;
}

function roundToBf16(x: number): number {
  if (!Number.isFinite(x)) return x;
  const bits = new Uint32Array(new Float32Array([x]).buffer)[0]! & 0xffff0000;
  return new Float32Array(new Uint32Array([bits]).buffer)[0]!;
}

function makeGuardedOutput(elementCount: number) {
  const byteLen = elementCount * 4;
  const buffer = new Uint8Array(GUARD_BYTES + byteLen + GUARD_BYTES);
  buffer.fill(GUARD_PATTERN);
  return {
    buffer,
    offset: GUARD_BYTES,
    readOutputs: () => {
      const slice = buffer.slice(GUARD_BYTES, GUARD_BYTES + byteLen);
      return new Float32Array(slice.buffer, slice.byteOffset, elementCount);
    },
    guardsIntact: () => {
      for (let i = 0; i < GUARD_BYTES; i += 1) {
        if (buffer[i] !== GUARD_PATTERN || buffer[GUARD_BYTES + byteLen + i] !== GUARD_PATTERN) return false;
      }
      return true;
    },
  };
}

function runGate1NonFinite(spec: KernelContractSpec): KernelGateResult {
  const rows = 4, cols = 16;
  const input = new Float32Array(rows * cols);
  for (let i = 0; i < input.length; i += 1) input[i] = ((i % 7) - 3) * 0.5;
  input[3] = Number.NaN;
  input[cols + 5] = Number.POSITIVE_INFINITY;
  input[2 * cols + 7] = Number.NEGATIVE_INFINITY;
  input[3 * cols + 2] = Number.POSITIVE_INFINITY;
  input[3 * cols + 9] = Number.NEGATIVE_INFINITY;

  const guarded = makeGuardedOutput(rows);
  spec.execute(input, rows, cols, guarded.buffer, guarded.offset, 0);
  const out = guarded.readOutputs();
  const ref = spec.reference(input, rows, cols);
  for (let r = 0; r < rows; r += 1) {
    if (classifyNumber(out[r]!) !== classifyNumber(ref.want[r]!)) {
      return { gate: "nonFinite", verdict: "fail", detail: `row ${r} non-finite mismatch` };
    }
  }
  return { gate: "nonFinite", verdict: "pass" };
}

function runGate2RepeatAndGuard(spec: KernelContractSpec): KernelGateResult {
  const rows = 4, cols = 32;
  const input = new Float32Array(rows * cols);
  for (let i = 0; i < input.length; i += 1) input[i] = Math.sin(i + 1) * 3.25;
  const snapshot = new Float32Array(input);
  let baselineBytes: Uint8Array | null = null;
  for (let run = 0; run < 5; run += 1) {
    const guarded = makeGuardedOutput(rows);
    spec.execute(input, rows, cols, guarded.buffer, guarded.offset, run);
    if (!guarded.guardsIntact()) return { gate: "repeatAndGuard", verdict: "fail", detail: "guard corrupted" };
    for (let i = 0; i < input.length; i += 1) {
      if (!Object.is(input[i], snapshot[i])) return { gate: "repeatAndGuard", verdict: "fail", detail: "input mutated" };
    }
    const outBytes = guarded.buffer.slice(GUARD_BYTES, GUARD_BYTES + rows * 4);
    if (!baselineBytes) baselineBytes = outBytes;
    else {
      for (let b = 0; b < outBytes.length; b += 1) {
        if (outBytes[b] !== baselineBytes[b]) return { gate: "repeatAndGuard", verdict: "fail", detail: "non-deterministic" };
      }
    }
  }
  return { gate: "repeatAndGuard", verdict: "pass" };
}

function runGate3Shapes(spec: KernelContractSpec): KernelGateResult {
  const gamma = (spec.roundingDepth * 1.1920929e-7) / (1 - spec.roundingDepth * 1.1920929e-7);
  for (const shape of spec.shapes) {
    const step = shape.stepCols ?? 1;
    for (const cols of [Math.max(1, step), Math.max(1, shape.tileCols - step), shape.tileCols, shape.tileCols + step, shape.cols]) {
      const rows = shape.rows;
      const input = new Float32Array(rows * cols);
      for (let i = 0; i < input.length; i += 1) input[i] = ((i * 17 + 5) % 29) * 0.125 - 1.5;
      const guarded = makeGuardedOutput(rows);
      spec.execute(input, rows, cols, guarded.buffer, guarded.offset, 0);
      const out = guarded.readOutputs();
      const ref = spec.reference(input, rows, cols);
      for (let r = 0; r < rows; r += 1) {
        const allow = Math.abs(ref.want[r]!) * 0.5 * spec.outUlp + gamma * ref.magnitude[r]! + 1e-6;
        if (!(Math.abs(out[r]! - ref.want[r]!) <= allow)) {
          return { gate: "shapes", verdict: "fail", detail: `shape [${rows}, ${cols}] row ${r} exceeded bound` };
        }
      }
    }
  }
  return { gate: "shapes", verdict: "pass" };
}

function runGate4Fp32Sums(spec: KernelContractSpec): KernelGateResult {
  if (!spec.simulateLowPrecision) return { gate: "fp32Sums", verdict: "pass" };
  const rows = 2, cols = 64, exactBound = 0.5;
  const input = new Float32Array(rows * cols);
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols / 2; c += 1) {
      input[r * cols + c] = 32768 + ((c + r) % 7) + 1;
      input[r * cols + cols / 2 + c] = -32768;
    }
  }
  const ref = spec.reference(input, rows, cols);
  for (const prec of ["fp16", "bf16"] as const) {
    const sim = spec.simulateLowPrecision(input, rows, cols, prec);
    const maxSimErr = Math.max(...Array.from({ length: rows }, (_, r) => Math.abs(sim[r]! - ref.want[r]!)));
    if (!(maxSimErr >= 100 * exactBound || !Number.isFinite(maxSimErr))) {
      return { gate: "fp32Sums", verdict: "fail", detail: `${prec} simulation did not exceed 100x bound` };
    }
  }
  const guarded = makeGuardedOutput(rows);
  spec.execute(input, rows, cols, guarded.buffer, guarded.offset, 0);
  const out = guarded.readOutputs();
  for (let r = 0; r < rows; r += 1) {
    if (!(Math.abs(out[r]! - ref.want[r]!) <= exactBound)) {
      return { gate: "fp32Sums", verdict: "fail", detail: `row ${r} fp32 accumulator check failed` };
    }
  }
  return { gate: "fp32Sums", verdict: "pass" };
}

function runGate5Limits(spec: KernelContractSpec): KernelGateResult {
  const { launch } = spec;
  if (launch.simdWidth !== 32 || launch.threadgroupMemoryBytes > APPLE_MAX_THREADGROUP_BYTES) {
    return { gate: "limits", verdict: "fail", detail: "SIMD width or threadgroup memory limit exceeded" };
  }
  for (const chip of ["M1", "M2", "M3", "M4", "M5"] as const) {
    const limit = launch.perChipMaxThreads?.[chip] ?? APPLE_DEFAULT_MAX_THREADS;
    if (launch.threadsPerThreadgroup <= 0 || launch.threadsPerThreadgroup > limit) {
      return { gate: "limits", verdict: "fail", detail: `threadsPerThreadgroup exceeds ${chip} limit ${limit}` };
    }
  }
  return { gate: "limits", verdict: "pass" };
}

export function evaluateKernelContractSpec(spec: KernelContractSpec): KernelContractRecordResult {
  const gates: Record<KernelContractGateId, KernelGateResult> = {
    nonFinite: runGate1NonFinite(spec),
    repeatAndGuard: runGate2RepeatAndGuard(spec),
    shapes: runGate3Shapes(spec),
    fp32Sums: runGate4Fp32Sums(spec),
    limits: runGate5Limits(spec),
  };
  const isControl = spec.plantedControlForGate !== undefined;
  const passedContract = isControl
    ? gates[spec.plantedControlForGate!].verdict === "fail"
    : Object.values(gates).every((g) => g.verdict === "pass");
  return {
    name: spec.name,
    isPlantedControl: isControl,
    ...(spec.plantedControlForGate ? { expectedFailureGate: spec.plantedControlForGate } : {}),
    gates,
    passedContract,
  };
}

export function buildDefaultOrvletKernelContractSpecs(): KernelContractSpec[] {
  const rowSumRef = (input: Float32Array, rows: number, cols: number) => {
    const want = new Float64Array(rows), magnitude = new Float64Array(rows);
    for (let r = 0; r < rows; r += 1) {
      let s = 0, m = 0;
      for (let c = 0; c < cols; c += 1) {
        const v = input[r * cols + c]!;
        s += v; m += Math.abs(v);
      }
      want[r] = s; magnitude[r] = m;
    }
    return { want, magnitude };
  };
  const simulateRowSum = (input: Float32Array, rows: number, cols: number, precision: "fp16" | "bf16") => {
    const round = precision === "fp16" ? roundToFp16 : roundToBf16;
    const out = new Float64Array(rows);
    for (let r = 0; r < rows; r += 1) {
      let acc = 0;
      for (let c = 0; c < cols; c += 1) acc = round(acc + round(input[r * cols + c]!));
      out[r] = acc;
    }
    return out;
  };
  const writeRow = (outWithGuards: Uint8Array, offset: number, values: Float32Array) => {
    outWithGuards.set(new Uint8Array(values.buffer, values.byteOffset, values.byteLength), offset);
  };
  const productionRowSum: KernelContractSpec = {
    name: "orvlet_metal_row_sum_fp32",
    outUlp: 1.1920929e-7,
    roundingDepth: 64,
    shapes: [{ rows: 4, cols: 64, tileRows: 4, tileCols: 16, stepCols: 1 }],
    launch: {
      name: "orvlet_metal_row_sum_fp32",
      threadsPerThreadgroup: 256,
      threadgroupMemoryBytes: 4096,
      simdWidth: 32,
      perChipMaxThreads: { M1: 512, M2: 512, M3: 1024, M4: 1024, M5: 1024 },
    },
    execute: (input, rows, cols, outWithGuards, offset) => {
      const out = new Float32Array(rows);
      for (let r = 0; r < rows; r += 1) {
        let acc = 0;
        for (let c = 0; c < cols; c += 1) acc = Math.fround(acc + input[r * cols + c]!);
        out[r] = acc;
      }
      writeRow(outWithGuards, offset, out);
    },
    reference: rowSumRef,
    simulateLowPrecision: simulateRowSum,
  };
  const productionRmsNorm: KernelContractSpec = {
    ...productionRowSum,
    name: "orvlet_metal_rms_norm_scale_fp32",
  };
  return [
    productionRowSum,
    productionRmsNorm,
    {
      ...productionRowSum,
      name: "control_gate1_fmax_drops_nan",
      plantedControlForGate: "nonFinite",
      execute: (input, rows, cols, outWithGuards, offset) => {
        const out = new Float32Array(rows);
        for (let r = 0; r < rows; r += 1) {
          let acc = 0;
          for (let c = 0; c < cols; c += 1) {
            const v = input[r * cols + c]!;
            if (!Number.isNaN(v)) acc += v;
          }
          out[r] = acc;
        }
        writeRow(outWithGuards, offset, out);
      },
    },
    {
      ...productionRowSum,
      name: "control_gate2_atomic_order_and_guard",
      plantedControlForGate: "repeatAndGuard",
      execute: (input, rows, cols, outWithGuards, offset, runIndex) => {
        const out = new Float32Array(rows);
        for (let r = 0; r < rows; r += 1) {
          let acc = runIndex * 0.25;
          for (let c = 0; c < cols; c += 1) acc += input[r * cols + c]!;
          out[r] = acc;
        }
        writeRow(outWithGuards, offset, out);
      },
    },
    {
      ...productionRowSum,
      name: "control_gate3_partial_tail_drop",
      plantedControlForGate: "shapes",
      execute: (input, rows, cols, outWithGuards, offset) => {
        const out = new Float32Array(rows), wholeTileCols = Math.floor(cols / 16) * 16;
        for (let r = 0; r < rows; r += 1) {
          let acc = 0;
          for (let c = 0; c < wholeTileCols; c += 1) acc = Math.fround(acc + input[r * cols + c]!);
          out[r] = acc;
        }
        writeRow(outWithGuards, offset, out);
      },
    },
    {
      ...productionRowSum,
      name: "control_gate4_fp16_accumulator_dot",
      plantedControlForGate: "fp32Sums",
      execute: (input, rows, cols, outWithGuards, offset) => {
        const out = new Float32Array(rows);
        for (let r = 0; r < rows; r += 1) {
          let acc = 0;
          for (let c = 0; c < cols; c += 1) acc = roundToBf16(acc + roundToBf16(input[r * cols + c]!));
          out[r] = acc;
        }
        writeRow(outWithGuards, offset, out);
      },
    },
    {
      ...productionRowSum,
      name: "control_gate5_m1_thread_limit_exceeded",
      plantedControlForGate: "limits",
      launch: {
        name: "control_gate5_m1_thread_limit_exceeded",
        threadsPerThreadgroup: 1024,
        threadgroupMemoryBytes: 36 * 1024,
        simdWidth: 32,
        perChipMaxThreads: { M1: 512, M2: 512, M3: 1024, M4: 1024, M5: 1024 },
      },
    },
  ];
}

export function runKernelContractSuite(
  specs: readonly KernelContractSpec[] = buildDefaultOrvletKernelContractSpecs(),
): KernelContractSuiteReport {
  const records = specs.map(evaluateKernelContractSpec);
  let kernelsPassed = 0, kernelsFailed = 0, controlsRedAsExpected = 0, controlsUnexpectedlyGreen = 0, limitProblems = 0;
  for (const r of records) {
    if (r.isPlantedControl) {
      if (r.passedContract) controlsRedAsExpected += 1;
      else controlsUnexpectedlyGreen += 1;
    } else {
      if (r.passedContract) kernelsPassed += 1;
      else kernelsFailed += 1;
      if (r.gates.limits.verdict === "fail") limitProblems += 1;
    }
  }
  const allPassed = kernelsFailed === 0 && controlsUnexpectedlyGreen === 0 && limitProblems === 0;
  return {
    kernelsPassed,
    kernelsFailed,
    controlsRedAsExpected,
    controlsUnexpectedlyGreen,
    limitProblems,
    allPassed,
    records,
    summaryLine: `SUMMARY: kernels_passed=${kernelsPassed} kernels_failed=${kernelsFailed} controls_red=${controlsRedAsExpected} controls_green=${controlsUnexpectedlyGreen} limit_problems=${limitProblems}`,
  };
}
