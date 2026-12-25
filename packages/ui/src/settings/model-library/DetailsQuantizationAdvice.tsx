// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Details -> Quantization for this Mac (specs/model-quantization-recommendations-v153-row-1241.md).
import type { OrvletEngineModelDetails } from "@orvlet/shared";
import type { DetailsQuantizationRecommendation } from "./modelQuantizationRecommendation-v153-row-1241.js";

export function DetailsQuantizationAdvice({
  details,
  advice,
}: {
  details: OrvletEngineModelDetails;
  advice: DetailsQuantizationRecommendation | undefined;
}) {
  return (
    <section
      className="space-y-1 rounded-lg border border-border px-3 py-2"
      aria-label="Quantization for this Mac"
      data-testid="model-library-quantization-advice"
    >
      <h3 className="text-ui-sm font-medium text-foreground">Quantization for this Mac</h3>
      {!advice ? (
        <p className="text-ui-sm text-foreground-subtle">
          Unavailable: the recommendation needs this Mac&apos;s memory, its logical cores and a thermal reading
          from the running Engine.
        </p>
      ) : (
        <>
          <p className="text-ui-sm text-foreground-subtle">
            Target: MLX {advice.target.mlx} / GGUF {advice.target.gguf}. {advice.target.explanation}
          </p>
          <p className="text-ui-sm text-foreground">
            {details.format === "gguf"
              ? advice.variant
                ? `Recommended variant: ${advice.variant.name} (${advice.variant.quantization ?? "unknown"}), the highest at or below the target that fits comfortably at the selected context${advice.kvCacheAssumed ? ", with the KV cache assumed from typical models of this size because the repository lists no layer shape" : ""}.`
                : "No available variant at or below this target has a known comfortable fit at the selected context."
              : `This repository is ${details.quantization ?? "of unstated quantization"}; the MLX target for this Mac is ${advice.target.mlx}. Orvlet does not re-quantize or substitute it.`}
          </p>
        </>
      )}
    </section>
  );
}
