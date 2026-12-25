import type { OrvletEngineBenchmarkReceipt } from "./orvlet-engine-benchmark-receipt.js";
import { describeOrvletEngineAttentionKernel } from "./orvlet-engine-attention-kernel.js";

/** "Prefill 9,105 tok/s · generation 136.9 tok/s · first token 36 ms" for a receipt's medians. */
export function describeOrvletEngineBenchmark(receipt: OrvletEngineBenchmarkReceipt): string {
  const { summary } = receipt;
  const parts = [
    // The prefill rate is the pure prompt-processing stage; "first token" is the end-to-end clock
    // (specs/orvlet-engine-runtime-parity.md, "Benchmark stages").
    summary.medianPromptTokensPerSecond != null
      ? `prefill ${Math.round(summary.medianPromptTokensPerSecond).toLocaleString("en-US")} tok/s`
      : undefined,
    summary.medianGenerationTokensPerSecond != null
      ? `generation ${summary.medianGenerationTokensPerSecond.toFixed(1)} tok/s`
      : undefined,
    `first token ${Math.round(summary.medianTimeToFirstTokenMs)} ms`,
    summary.medianFollowUpTimeToFirstTokenMs != null
      ? `follow-up first token ${Math.round(summary.medianFollowUpTimeToFirstTokenMs)} ms`
      : undefined,
    receipt.draftAcceptance != null
      ? `draft acceptance ${Math.round(receipt.draftAcceptance * 100)}%`
      : undefined,
    receipt.model.flashAttention && receipt.model.flashAttention !== "auto"
      ? `flash attention ${receipt.model.flashAttention}`
      : undefined,
    receipt.model.attentionKernel ? describeOrvletEngineAttentionKernel(receipt.model.attentionKernel) : undefined,
    summary.peakProcessFootprintBytes != null
      ? `engine memory ${(summary.peakProcessFootprintBytes / 1024 ** 3).toFixed(2)} GB`
      : undefined,
    receipt.model.prefillChunk ? `prefill chunk ${receipt.model.prefillChunk}` : undefined,
    receipt.model.gpuLayers != null ? `${receipt.model.offloadedLayers ?? receipt.model.gpuLayers} GPU layers` : undefined,
    receipt.model.gpuLayers != null && receipt.model.cpuThreads != null
      ? `${receipt.model.cpuThreads} CPU threads`
      : undefined,
    receipt.model.mmap && receipt.model.mmap !== "auto" ? `memory mapping ${receipt.model.mmap}` : undefined,
    receipt.model.mlock ? "memory locked" : undefined,
    receipt.model.draftMinContinueProbability != null
      ? `adaptive draft below ${Math.round(receipt.model.draftMinContinueProbability * 100)}%${
          receipt.model.draftMeanTokens != null ? ` (${receipt.model.draftMeanTokens.toFixed(1)} tokens per round)` : ""
        }`
      : undefined,
  ].filter((part): part is string => part !== undefined);
  const text = parts.join(" · ");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)} (median of ${receipt.settings.runs} ${receipt.settings.runs === 1 ? "run" : "runs"}, ${receipt.settings.promptTokens} prompt tokens)`;
}

