// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { z } from "zod";

/**
 * The attention kernel a loaded GGUF model actually runs (specs/metal-flash-attention-toggle.md),
 * observed by the Engine in an executed one-token graph: `metal` is fused flash attention on Metal,
 * `cpu` is fused flash attention computed by the CPU backend, `unfused` is the separate
 * matrix-multiply and softmax path, `none` means the model has no attention layers.
 * `metalSupported` says whether the Metal device supports every fused node and `metalCapableNodes`
 * how many it supports: none means Metal has no kernel (for example the head size), some means
 * partial support, all means the attention was placed on the CPU anyway.
 */
export const orvletEngineAttentionKernelSchema = z
  .object({
    kernel: z.enum(["metal", "cpu", "mixed", "other", "unfused", "none"]),
    fusedNodes: z.number().int().nonnegative().max(1_000_000),
    headDim: z.number().int().positive().max(65_536).nullish(),
    metalSupported: z.boolean().nullish(),
    metalCapableNodes: z.number().int().nonnegative().max(1_000_000).nullish(),
  })
  .passthrough();
export type OrvletEngineAttentionKernel = z.infer<typeof orvletEngineAttentionKernelSchema>;

/** "Metal flash attention kernel" and similar, for status lines and benchmark summaries. */
export function describeOrvletEngineAttentionKernel(value: OrvletEngineAttentionKernel): string {
  const head = value.headDim != null ? ` for head size ${value.headDim}` : "";
  switch (value.kernel) {
    case "metal":
      return "Metal flash attention kernel";
    case "cpu":
      // Only a probe that asked Metal names a reason; older receipts state none.
      if (value.metalSupported === false) {
        const partial = partialMetalSupport(value);
        return partial ? `flash attention on CPU (${partial})` : `flash attention on CPU (no Metal kernel${head})`;
      }
      if (value.metalSupported === true) return "flash attention on CPU (attention placed on CPU)";
      return "flash attention on CPU";
    case "mixed":
      if (value.metalSupported === false)
        return `flash attention split between Metal and CPU (${partialMetalSupport(value) ?? "no Metal kernel for some attention nodes"})`;
      if (value.metalSupported === true) return "flash attention split between Metal and CPU (attention partly placed on CPU)";
      return "flash attention split between Metal and CPU";
    case "other":
      return "flash attention on another backend";
    case "unfused":
      return "unfused attention";
    case "none":
      return "no attention layers";
  }
}

/** "Metal kernel for only 8 of 16 attention nodes" when Metal supports some but not all fused nodes. */
function partialMetalSupport(value: OrvletEngineAttentionKernel): string | undefined {
  const capable = value.metalCapableNodes;
  return capable != null && capable > 0 && capable < value.fusedNodes
    ? `Metal kernel for only ${capable} of ${value.fusedNodes} attention nodes`
    : undefined;
}

/** Flash attention at load (specs/orvlet-engine-runtime-parity.md, "Flash attention"); off is GGUF only. */
export const orvletEngineFlashAttentionSchema = z.enum(["auto", "on", "off"]);
export type OrvletEngineFlashAttention = z.infer<typeof orvletEngineFlashAttentionSchema>;
