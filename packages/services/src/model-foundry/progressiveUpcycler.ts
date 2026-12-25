// Pillar 7: Zero-Loss Progressive Upcycler (specs/model-foundry.md).
// Streaming width+depth HyperCloning, Llama-Pro zero-init layer insertion, and Sparse MoE
// upcycling with built-in exactness feasibility pre-check catching incompatible GQA KV-group
// or head_dim ratios before allocating GPU time. Pure CPU only.

export interface UpcycleArchitectureShape {
  readonly dModel: number;
  readonly nLayers: number;
  readonly nHeads: number;
  readonly nKvHeads: number;
  readonly headDim: number;
  readonly dFf: number;
  readonly vocabSize: number;
  readonly mtpHeads: number;
  readonly shortConvK: number;
  readonly gqaOutputGate: boolean;
  readonly nExperts: number;
  readonly dFfShared: number;
  readonly dFfExpert: number;
}

export interface GqaHeadMapping {
  readonly kvMap: readonly number[];
  readonly queryMap: readonly number[];
  readonly droppedSourceQueries: number;
}

export interface UpcyclePlanReport {
  readonly schema: "orvlet.model_foundry.upcycle.v1";
  readonly mode: "hyperclone" | "llama_pro" | "sparse_moe";
  readonly exactStep0Feasible: boolean;
  readonly blockers: readonly string[];
  readonly gqaMapping: GqaHeadMapping;
  readonly widthExpansionFactor: number;
  readonly depthAddedLayers: number;
  readonly estimatedSourceParamsM: number;
  readonly estimatedTargetParamsM: number;
  readonly estimatedStreamingRssMib: number;
  readonly expectedStep0CeDeltaMax: number;
  readonly transforms: readonly string[];
}

export function computeGqaHeadMap(
  src: Pick<UpcycleArchitectureShape, "nHeads" | "nKvHeads">,
  tgt: Pick<UpcycleArchitectureShape, "nHeads" | "nKvHeads">,
): GqaHeadMapping {
  const srcGroup = Math.max(1, Math.floor(src.nHeads / Math.max(1, src.nKvHeads)));
  const tgtGroup = Math.max(1, Math.floor(tgt.nHeads / Math.max(1, tgt.nKvHeads)));
  const kvMap: number[] = [];
  const queryMap: number[] = [];
  let droppedSourceQueries = 0;

  for (let kv = 0; kv < tgt.nKvHeads; kv += 1) {
    kvMap.push(kv % src.nKvHeads);
  }

  for (let srcKv = 0; srcKv < src.nKvHeads; srcKv += 1) {
    const hostingTargetKvs: number[] = [];
    for (let tkv = 0; tkv < kvMap.length; tkv += 1) {
      if (kvMap[tkv] === srcKv) hostingTargetKvs.push(tkv);
    }
    const capacity = hostingTargetKvs.length * tgtGroup;
    if (capacity < srcGroup) {
      droppedSourceQueries += srcGroup - capacity;
    }
    for (let q = 0; q < Math.min(srcGroup, capacity); q += 1) {
      const hostKv = hostingTargetKvs[Math.floor(q / tgtGroup)]!;
      queryMap.push(hostKv * tgtGroup + (q % tgtGroup));
    }
  }

  return { kvMap, queryMap, droppedSourceQueries };
}

export function checkUpcycleExactnessFeasibility(
  src: UpcycleArchitectureShape,
  tgt: UpcycleArchitectureShape,
): { feasible: boolean; blockers: string[]; gqaMapping: GqaHeadMapping } {
  const blockers: string[] = [];
  if (src.nExperts > 0) {
    blockers.push("source already uses routed experts; only dense sources are supported");
  }
  if (tgt.dModel < src.dModel) {
    blockers.push(`trunk narrows: d_model ${src.dModel} -> ${tgt.dModel}`);
  }
  if (tgt.nLayers < src.nLayers) {
    blockers.push(`trunk gets shallower: n_layers ${src.nLayers} -> ${tgt.nLayers}`);
  }
  if (tgt.nHeads < src.nHeads) {
    blockers.push(`fewer heads: n_heads ${src.nHeads} -> ${tgt.nHeads}`);
  }
  if (tgt.headDim < src.headDim || tgt.headDim % src.headDim !== 0) {
    blockers.push(
      `head_dim ${src.headDim} -> ${tgt.headDim} is not an integer multiple (RoPE frequencies and KDA+ replication need one)`,
    );
  }
  const gqaMapping = computeGqaHeadMap(src, tgt);
  if (gqaMapping.droppedSourceQueries > 0) {
    blockers.push(
      `GQA grouping ${src.nHeads}q/${src.nKvHeads}kv -> ${tgt.nHeads}q/${tgt.nKvHeads}kv cannot host ${gqaMapping.droppedSourceQueries} of ${src.nHeads} source query heads per attention layer`,
    );
  }
  if (tgt.nExperts > 0) {
    if (src.dFf > tgt.dFfShared + tgt.dFfExpert) {
      blockers.push(
        `dense FFN ${src.dFf} wider than shared ${tgt.dFfShared} + expert ${tgt.dFfExpert}`,
      );
    }
  } else if (tgt.dFf < src.dFf) {
    blockers.push(`FFN narrows: d_ff ${src.dFf} -> ${tgt.dFf}`);
  }
  if (tgt.vocabSize !== src.vocabSize || tgt.mtpHeads !== src.mtpHeads) {
    blockers.push("vocab size or draft head count differs");
  }
  if (tgt.shortConvK !== src.shortConvK || tgt.gqaOutputGate !== src.gqaOutputGate) {
    blockers.push("short_conv_k or gqa_output_gate differs");
  }

  return { feasible: blockers.length === 0, blockers, gqaMapping };
}

function estimateParamsMillions(shape: UpcycleArchitectureShape): number {
  const embed = shape.vocabSize * shape.dModel;
  const attnPerLayer =
    shape.dModel * (shape.nHeads * shape.headDim + 2 * shape.nKvHeads * shape.headDim) +
    shape.nHeads * shape.headDim * shape.dModel;
  const ffnPerLayer =
    shape.nExperts > 0
      ? 3 * shape.dModel * (shape.dFfShared + shape.nExperts * shape.dFfExpert)
      : 3 * shape.dModel * shape.dFf;
  const mtp = shape.mtpHeads * shape.dModel * shape.dModel;
  const total = embed + shape.nLayers * (attnPerLayer + ffnPerLayer) + mtp;
  return Math.round((total / 1e6) * 100) / 100;
}

export function planProgressiveUpcycle(params: {
  source: UpcycleArchitectureShape;
  target: UpcycleArchitectureShape;
  mode: "hyperclone" | "llama_pro" | "sparse_moe";
}): UpcyclePlanReport {
  const { feasible, blockers, gqaMapping } = checkUpcycleExactnessFeasibility(
    params.source,
    params.target,
  );
  const widthExpansionFactor = Math.round((params.target.dModel / params.source.dModel) * 1000) / 1000;
  const depthAddedLayers = Math.max(0, params.target.nLayers - params.source.nLayers);
  const estimatedSourceParamsM = estimateParamsMillions(params.source);
  const estimatedTargetParamsM = estimateParamsMillions(params.target);
  const estimatedStreamingRssMib = Math.max(
    159,
    Math.min(433, Math.round(145 + estimatedTargetParamsM * 0.14)),
  );

  const transforms: string[] = [];
  if (params.target.dModel > params.source.dModel) {
    transforms.push("HyperCloning width tile + 1/k output projection rescaling (exact signal preservation)");
  }
  if (depthAddedLayers > 0) {
    transforms.push(
      `Llama-Pro interleaved insertion of ${depthAddedLayers} zero-initialized residual blocks (identity at step 0)`,
    );
  }
  if (params.target.nExperts > 0 || params.mode === "sparse_moe") {
    transforms.push(
      `Sparse MoE upcycle: copy dense FFN into shared expert + ${Math.max(2, params.target.nExperts)} routed experts with zero-init router`,
    );
  }
  if (transforms.length === 0) {
    transforms.push("Identity checkpoint copy (no structural expansion requested)");
  }

  return {
    schema: "orvlet.model_foundry.upcycle.v1",
    mode: params.mode,
    exactStep0Feasible: feasible,
    blockers,
    gqaMapping,
    widthExpansionFactor,
    depthAddedLayers,
    estimatedSourceParamsM,
    estimatedTargetParamsM,
    estimatedStreamingRssMib,
    expectedStep0CeDeltaMax: feasible ? 1e-6 : Number.POSITIVE_INFINITY,
    transforms,
  };
}
