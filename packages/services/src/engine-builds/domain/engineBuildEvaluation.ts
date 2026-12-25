// Engine builds (specs/agent-built-inference-engines.md, "Evidence gates"): correctness,
// repeatability, quality and resource gates are judged before performance, against the run's frozen
// criteria and the baseline's reference outputs on identical inputs. Pure functions.
import type {
  EngineBuildCriteria,
  EngineBuildEvaluation,
  EngineBuildMeasurement,
  EngineBuildSample,
  EngineProfile,
  PhysicalLimits,
} from "./engineBuildModel.js";

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/**
 * Divergence of `text` from `reference`: 0 when equal, else 1 - (shared prefix / longer length).
 * Greedy decoding diverges once and does not reconverge, so the shared prefix is the honest measure.
 */
export function driftFraction(reference: string, text: string): number {
  if (reference === text) return 0;
  const longer = Math.max(reference.length, text.length);
  let shared = 0;
  while (shared < reference.length && shared < text.length && reference[shared] === text[shared]) shared += 1;
  return longer === 0 ? 0 : 1 - shared / longer;
}

/** The reference outputs: the baseline's first measured sample of every workload. */
export function referenceOutputs(baseline: EngineBuildMeasurement): Map<string, string> {
  const references = new Map<string, string>();
  for (const workload of baseline.workloads) {
    const first = workload.samples[0];
    if (first) references.set(workload.workloadId, first.text);
  }
  return references;
}

function decodeRate(sample: EngineBuildSample): number {
  if (sample.serverDecodeTokensPerSecond !== null) return sample.serverDecodeTokensPerSecond;
  const decodeMs = sample.totalMs - sample.ttftMs;
  return sample.outputTokens > 1 && decodeMs > 0 ? ((sample.outputTokens - 1) * 1000) / decodeMs : 0;
}

export interface EvaluationInput {
  candidateId: string;
  attemptId: string;
  measurement: EngineBuildMeasurement;
  /** Null when this candidate is the baseline itself. */
  baseline: EngineBuildMeasurement | null;
  criteria: EngineBuildCriteria;
  limits: PhysicalLimits;
  /** The candidate's profile; a `fusedDecode` candidate must show its kernels and fused steps. */
  profile?: EngineProfile;
  expectedWorkloadIds: readonly string[];
}

export function evaluateCandidate(input: EvaluationInput): EngineBuildEvaluation {
  const { measurement, criteria } = input;
  const reference = referenceOutputs(input.baseline ?? measurement);
  const samples = measurement.workloads.flatMap((workload) => workload.samples);
  const measuredIds = measurement.workloads.map((workload) => workload.workloadId);
  const sameInputs = input.expectedWorkloadIds.length === measuredIds.length
    && input.expectedWorkloadIds.every((workloadId) => measuredIds.includes(workloadId));

  const empty = samples.filter((sample) => sample.outputTokens < 1 || !["stop", "length"].includes(sample.finishReason));
  const kernelProblem = !input.profile?.fusedDecode ? null
    : !measurement.kernels?.length ? "The engine reported no fused-decode kernels for this kernel candidate."
      : !(measurement.fusedForwards && measurement.fusedForwards > 0) ? "The fused path served no decode steps (fusedForwards is 0); this was not a kernel run."
        : null;
  const correctness = {
    passed: sameInputs && samples.length > 0 && empty.length === 0 && kernelProblem === null,
    detail: !sameInputs ? "The measurement does not cover exactly the frozen workloads."
      : empty.length ? `${empty.length} sample(s) produced no output or ended abnormally.`
        : kernelProblem ?? (input.profile?.fusedDecode
          ? `${samples.length} samples completed; ${measurement.kernels?.length} kernels, ${measurement.fusedForwards} fused steps.`
          : `${samples.length} samples completed.`),
  };

  const unstable = measurement.workloads.filter((workload) => new Set(workload.samples.map((sample) => sample.text)).size > 1);
  const repeatability = {
    passed: !criteria.requireRepeatable || unstable.length === 0,
    detail: unstable.length ? `Outputs varied across repetitions in: ${unstable.map((item) => item.workloadId).join(", ")}.`
      : "Every repetition produced the same output.",
  };

  let worstDrift = 0;
  for (const workload of measurement.workloads) {
    const expected = reference.get(workload.workloadId) ?? "";
    for (const sample of workload.samples) worstDrift = Math.max(worstDrift, driftFraction(expected, sample.text));
  }
  const quality = criteria.exactness === "exact"
    ? { passed: worstDrift === 0, detail: worstDrift === 0 ? "Outputs equal the baseline reference exactly." : `Outputs differ from the baseline reference (drift ${worstDrift.toFixed(4)}); exactness is required.` }
    : { passed: worstDrift <= criteria.maxDriftFraction, detail: `Worst drift ${worstDrift.toFixed(4)} against budget ${criteria.maxDriftFraction}.` };

  const resource = {
    passed: measurement.peakMemoryBytes > 0 && measurement.peakMemoryBytes <= criteria.maxPeakMemoryBytes,
    detail: `Peak MLX memory ${measurement.peakMemoryBytes} bytes against limit ${criteria.maxPeakMemoryBytes}.`,
  };

  const decode = median(samples.map(decodeRate));
  const baselineSamples = (input.baseline ?? measurement).workloads.flatMap((workload) => workload.samples);
  const baselineDecode = median(baselineSamples.map(decodeRate));
  const versus = baselineDecode > 0 ? decode / baselineDecode : 0;
  const performance = {
    passed: versus >= criteria.minDecodeFractionOfBaseline,
    detail: `Median decode ${decode.toFixed(2)} tok/s = ${versus.toFixed(3)} x baseline (minimum ${criteria.minDecodeFractionOfBaseline}).`,
  };
  const gates = { correctness, repeatability, quality, resource, performance };
  return {
    candidateId: input.candidateId,
    attemptId: input.attemptId,
    eligible: Object.values(gates).every((gate) => gate.passed),
    gates,
    performance: {
      medianDecodeTokensPerSecond: decode,
      medianTtftMs: median(samples.map((sample) => sample.ttftMs)),
      medianPrefillTokensPerSecond: median(samples.map((sample) => sample.serverPrefillTokensPerSecond ?? 0)),
      decodeVersusBaseline: versus,
      fractionOfDecodeCeiling: decode / input.limits.decodeCeilingTokensPerSecond,
    },
  };
}
