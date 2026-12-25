// Declared scalar and architecture-validated hybrid cache arithmetic matching existing native adapters; this grants no engine support.
export interface GgufKvCacheGeometry {
  architecture: string;
  bytesPerToken: number;
  contextTokens: number;
  recurrentStateBytes?: number;
  /** Hybrid iSWA sliding-window bytes per padded cell (llama-kv-cache-iswa.cpp; e.g. gemma4, row 2909). */
  slidingWindowBytesPerToken?: number;
  /** Sliding-window span `n_swa` for `slidingWindowBytesPerToken`. */
  slidingWindowSize?: number;
}
/** Default micro-batch padding added to sliding-window cells in llama.cpp (`GGML_PAD(min(n_ctx, n_swa + n_ubatch), 256)`). */
export const GGUF_DEFAULT_SWA_UBATCH = 512;
export const GGUF_CACHE_KEY = /\.(?:block_count|embedding_length|context_length|nextn_predict_layers|full_attention_interval|rope\.dimension_count(?:_swa)?|attention\.(?:head_count|head_count_kv|key_length|value_length|key_length_mla|value_length_mla|key_length_swa|value_length_swa|shared_kv_layers|layer_norm_rms_epsilon|recurrent_layers|sliding_window[^.]*|kv_lora_rank)|kda\.(?:head_dim|safe_gate|gate_lower_bound)|ssm\..+)$|^(?:gemma4|laguna)\.(?:feed_forward_length|leading_dense_block_count|expert_count|expert_used_count|expert_feed_forward_length|expert_shared_feed_forward_length|expert_shared_count|expert_gating_func|embedding_length_per_layer_input)$/u;
export function isGgufKvCacheGeometry(value: unknown): value is GgufKvCacheGeometry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const allowed = [
    "architecture",
    "bytesPerToken",
    "contextTokens",
    "recurrentStateBytes",
    "slidingWindowBytesPerToken",
    "slidingWindowSize",
  ];
  const hasSlidingBytes = Object.hasOwn(v, "slidingWindowBytesPerToken");
  const hasSlidingSize = Object.hasOwn(v, "slidingWindowSize");
  if (hasSlidingBytes !== hasSlidingSize) return false;
  return ["architecture", "bytesPerToken", "contextTokens"].every(key => Object.hasOwn(v, key)) && Object.keys(v).every(key => allowed.includes(key)) &&
    typeof v.architecture === "string" && /^[a-z0-9_-]{1,64}$/u.test(v.architecture) &&
    Number.isSafeInteger(v.bytesPerToken) && Number(v.bytesPerToken) > 0 &&
    Number.isSafeInteger(v.contextTokens) && Number(v.contextTokens) > 0 && Number(v.contextTokens) <= 1_048_576 &&
    (!Object.hasOwn(v, "recurrentStateBytes") || (Number.isSafeInteger(v.recurrentStateBytes) && Number(v.recurrentStateBytes) >= 0)) &&
    (!hasSlidingBytes || (Number.isSafeInteger(v.slidingWindowBytesPerToken) && Number(v.slidingWindowBytesPerToken) > 0 &&
      Number.isSafeInteger(v.slidingWindowSize) && Number(v.slidingWindowSize) > 0 && Number(v.slidingWindowSize) <= 1_048_576));
}
/** Total F16 cache bytes for `contextTokens`, mirroring `GGUFModelMetadata.cacheBytes(tokens:uBatch:)`. */
export function ggufKvCacheBytes(
  cache: GgufKvCacheGeometry,
  contextTokens: number,
  uBatch = GGUF_DEFAULT_SWA_UBATCH,
): number {
  if (contextTokens <= 0) return 0;
  const fullBytes = cache.bytesPerToken * contextTokens;
  let slidingBytes = 0;
  if (cache.slidingWindowBytesPerToken && cache.slidingWindowSize) {
    const bounded = Math.min(contextTokens, cache.slidingWindowSize + Math.max(0, uBatch));
    const paddedCells = Math.ceil(bounded / 256) * 256;
    slidingBytes = cache.slidingWindowBytesPerToken * paddedCells;
  }
  return fullBytes + slidingBytes + (cache.recurrentStateBytes ?? 0);
}
export function declaredGgufKvCache(
  architecture: string | undefined,
  values: Readonly<Record<string, number | null>>,
  arrays?: Readonly<Record<string, readonly number[] | null>>,
  floats?: Readonly<Record<string, number | null>>,
): GgufKvCacheGeometry | null | undefined {
  if (!architecture) return Object.keys(values).length || Object.keys(arrays ?? {}).length || Object.keys(floats ?? {}).length ? null : undefined;
  if (!/^[a-z0-9_-]{1,64}$/u.test(architecture)) return null;
  const entries = Object.entries(values).filter(([key]) => key.startsWith(architecture + "."));
  const arrayEntries = Object.entries(arrays ?? {}).filter(([key]) => key.startsWith(architecture + "."));
  const floatEntries = Object.entries(floats ?? {}).filter(([key]) => key.startsWith(architecture + "."));
  if (!entries.length && !arrayEntries.length && !floatEntries.length) return undefined;
  const n = (key: string) => values[architecture + "." + key];
  const valid = (value: number | null | undefined, max = 1_048_576): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= max;

  if (architecture === "gemma4") {
    const layers = n("block_count"), embedding = n("embedding_length"), heads = n("attention.head_count"), context = n("context_length");
    const draft = n("nextn_predict_layers") ?? 0;
    if (!valid(layers, 512) || !valid(embedding) || !valid(heads, 4096) || !valid(context) || draft !== 0) return null;
    const slidingPattern = arrays?.["gemma4.attention.sliding_window_pattern"];
    if (!Array.isArray(slidingPattern) || slidingPattern.length !== layers) return null;
    let hasSWA = false;
    for (const flag of slidingPattern) {
      if (flag !== 0 && flag !== 1) return null;
      if (flag === 1) hasSWA = true;
    }
    if (!hasSWA) return null;
    const slidingWindow = n("attention.sliding_window");
    if (!valid(slidingWindow)) return null;
    const sharedKV = n("attention.shared_kv_layers") ?? 0;
    if (typeof sharedKV !== "number" || !Number.isSafeInteger(sharedKV) || sharedKV < 0 || sharedKV >= layers) return null;
    const kvFromStart = layers - sharedKV;
    if (kvFromStart < 2) return null;
    for (let il = kvFromStart; il < layers; il += 1) {
      const isSWA = slidingPattern[il] === 1;
      const src = kvFromStart - (isSWA ? 2 : 1);
      if (src < 0 || (slidingPattern[src] === 1) !== isSWA) return null;
    }
    const kvHeadArray = arrays?.["gemma4.attention.head_count_kv"];
    const scalarKV = n("attention.head_count_kv");
    let perLayerKV: readonly number[];
    if (Array.isArray(kvHeadArray)) {
      if (kvHeadArray.length !== layers) return null;
      perLayerKV = kvHeadArray;
    } else if (valid(scalarKV, 4096)) {
      perLayerKV = Array.from({ length: layers }, () => scalarKV);
    } else {
      return null;
    }
    for (const h of perLayerKV) {
      if (!valid(h, 4096) || heads % h !== 0) return null;
    }
    const keyLength = n("attention.key_length"), valueLength = n("attention.value_length");
    const keyLengthSWA = n("attention.key_length_swa"), valueLengthSWA = n("attention.value_length_swa");
    if (!valid(keyLength) || !valid(valueLength) || keyLength !== valueLength ||
      !valid(keyLengthSWA) || !valid(valueLengthSWA) || keyLengthSWA !== valueLengthSWA) return null;
    const rmsEps = floats?.["gemma4.attention.layer_norm_rms_epsilon"];
    if (typeof rmsEps !== "number" || !Number.isFinite(rmsEps) || rmsEps <= 0) return null;
    const ffArray = arrays?.["gemma4.feed_forward_length"];
    if (ffArray !== undefined) {
      if (!Array.isArray(ffArray) || ffArray.length !== layers || !ffArray.every(v => valid(v))) return null;
    } else if (!valid(n("feed_forward_length"))) {
      return null;
    }
    const expertCount = n("expert_count") ?? 0;
    if (typeof expertCount !== "number" || !Number.isSafeInteger(expertCount) || expertCount < 0 || expertCount > 1024) return null;
    if (expertCount > 0) {
      const expertUsed = n("expert_used_count");
      if (!valid(expertUsed, expertCount)) return null;
      const expFFArray = arrays?.["gemma4.expert_feed_forward_length"];
      if (expFFArray !== undefined) {
        if (!Array.isArray(expFFArray) || expFFArray.length !== layers || !expFFArray.every(v => valid(v))) return null;
      } else if (!valid(n("expert_feed_forward_length"))) {
        return null;
      }
    }
    let fullHeadSum = 0;
    let swaHeadSum = 0;
    for (let il = 0; il < kvFromStart; il += 1) {
      if (slidingPattern[il] === 1) swaHeadSum += perLayerKV[il]!;
      else fullHeadSum += perLayerKV[il]!;
    }
    const bytesPerToken = fullHeadSum * (keyLength + valueLength) * 2;
    const slidingWindowBytesPerToken = swaHeadSum * (keyLengthSWA + valueLengthSWA) * 2;
    const result: GgufKvCacheGeometry = {
      architecture,
      bytesPerToken,
      contextTokens: context,
      slidingWindowBytesPerToken,
      slidingWindowSize: slidingWindow,
    };
    return isGgufKvCacheGeometry(result) ? result : null;
  }

  if (architecture === "laguna") {
    const layers = n("block_count"), embedding = n("embedding_length"), context = n("context_length");
    const draft = n("nextn_predict_layers") ?? 0;
    if (!valid(layers, 512) || !valid(embedding) || !valid(context) || draft !== 0) return null;
    const headArray = arrays?.["laguna.attention.head_count"];
    const scalarHead = n("attention.head_count");
    let perLayerHeads: readonly number[];
    if (Array.isArray(headArray)) {
      if (headArray.length !== layers) return null;
      perLayerHeads = headArray;
    } else if (valid(scalarHead, 4096)) {
      perLayerHeads = Array.from({ length: layers }, () => scalarHead);
    } else {
      return null;
    }
    const kvHeadArray = arrays?.["laguna.attention.head_count_kv"];
    const scalarKV = n("attention.head_count_kv");
    let perLayerKV: readonly number[];
    if (Array.isArray(kvHeadArray)) {
      if (kvHeadArray.length !== layers) return null;
      perLayerKV = kvHeadArray;
    } else if (valid(scalarKV, 4096)) {
      perLayerKV = Array.from({ length: layers }, () => scalarKV);
    } else {
      return null;
    }
    for (let il = 0; il < layers; il += 1) {
      const h = perLayerHeads[il]!, k = perLayerKV[il]!;
      if (!valid(h, 4096) || !valid(k, 4096) || h % k !== 0) return null;
    }
    const keyLength = n("attention.key_length"), valueLength = n("attention.value_length");
    if (!valid(keyLength) || !valid(valueLength) || keyLength !== valueLength || keyLength % 2 !== 0) return null;
    const rmsEps = floats?.["laguna.attention.layer_norm_rms_epsilon"];
    if (typeof rmsEps !== "number" || !Number.isFinite(rmsEps) || rmsEps <= 0) return null;
    const leadingDense = n("leading_dense_block_count");
    if (typeof leadingDense !== "number" || !Number.isSafeInteger(leadingDense) || leadingDense < 0 || leadingDense >= layers) return null;
    if (leadingDense > 0 && !valid(n("feed_forward_length"))) return null;
    const expertCount = n("expert_count");
    if (!valid(expertCount, 1024) || expertCount < 2 || !valid(n("expert_used_count"), expertCount)) return null;
    const expFFArray = arrays?.["laguna.expert_feed_forward_length"];
    if (expFFArray !== undefined) {
      if (!Array.isArray(expFFArray) || expFFArray.length !== layers || !expFFArray.every(v => valid(v))) return null;
    } else if (!valid(n("expert_feed_forward_length"))) {
      return null;
    }
    const slidingWindow = n("attention.sliding_window") ?? 0;
    if (typeof slidingWindow !== "number" || !Number.isSafeInteger(slidingWindow) || slidingWindow < 0 || slidingWindow > 1_048_576) return null;
    const isSWA: boolean[] = Array.from({ length: layers }, () => false);
    if (slidingWindow > 0) {
      const patternArr = arrays?.["laguna.attention.sliding_window_pattern"];
      if (patternArr !== undefined) {
        if (!Array.isArray(patternArr) || patternArr.length !== layers) return null;
        for (let il = 0; il < layers; il += 1) {
          if (patternArr[il] !== 0 && patternArr[il] !== 1) return null;
          isSWA[il] = patternArr[il] === 1;
        }
      } else {
        const period = n("attention.sliding_window_pattern") ?? 4;
        if (typeof period !== "number" || !Number.isSafeInteger(period) || period < 0 || period > 512) return null;
        for (let il = 0; il < layers; il += 1) {
          isSWA[il] = period === 0 || il % period !== 0;
        }
      }
    }
    let fullHeadSum = 0;
    let swaHeadSum = 0;
    for (let il = 0; il < layers; il += 1) {
      if (isSWA[il]) swaHeadSum += perLayerKV[il]!;
      else fullHeadSum += perLayerKV[il]!;
    }
    const bytesPerToken = fullHeadSum * (keyLength + valueLength) * 2;
    const slidingWindowBytesPerToken = swaHeadSum * (keyLength + valueLength) * 2;
    const result: GgufKvCacheGeometry = slidingWindowBytesPerToken > 0 && slidingWindow > 0
      ? { architecture, bytesPerToken, contextTokens: context, slidingWindowBytesPerToken, slidingWindowSize: slidingWindow }
      : { architecture, bytesPerToken, contextTokens: context };
    return isGgufKvCacheGeometry(result) ? result : null;
  }

  if (architecture === "bailingmoe3") {
    const layers = n("block_count"), embedding = n("embedding_length"), heads = n("attention.head_count"), context = n("context_length");
    const draft = n("nextn_predict_layers") ?? 0;
    if (!valid(layers, 512) || !valid(embedding) || !valid(heads, 4096) || !valid(context) ||
      typeof draft !== "number" || !Number.isSafeInteger(draft) || draft < 0 || draft > 1 || draft >= layers) return null;
    const trunk = layers - draft;
    const kvHeadArray = arrays?.[architecture + ".attention.head_count_kv"];
    if (!Array.isArray(kvHeadArray) || kvHeadArray.length !== layers) return null;
    let trunkKVHeadSum = 0;
    let trunkAttention = 0;
    let trunkRecurrent = 0;
    for (let i = 0; i < layers; i += 1) {
      const h = kvHeadArray[i];
      if (typeof h !== "number" || !Number.isSafeInteger(h) || h < 0 || h > 4096) return null;
      if (h > 0 && heads % h !== 0) return null;
      if (i < trunk) {
        if (h === 0) trunkRecurrent += 1;
        else { trunkAttention += 1; trunkKVHeadSum += h; }
      } else if (h === 0) {
        return null;
      }
    }
    if (trunkAttention === 0 || trunkRecurrent === 0) return null;
    const safeGate = n("kda.safe_gate");
    if (safeGate !== undefined && safeGate !== 1) return null;
    const lowerBound = floats?.[architecture + ".kda.gate_lower_bound"];
    if (typeof lowerBound !== "number" || !Number.isFinite(lowerBound) || lowerBound >= 0) return null;
    const kdaHeadDim = n("kda.head_dim"), convKernel = n("ssm.conv_kernel");
    const kvLoraRank = n("attention.kv_lora_rank"), ropeDim = n("rope.dimension_count");
    const keyLength = n("attention.key_length"), keyMLA = n("attention.key_length_mla"), valueMLA = n("attention.value_length_mla");
    if (!valid(kdaHeadDim) || !valid(convKernel, 64) || convKernel < 2 ||
      !valid(kvLoraRank) || !valid(ropeDim) || !valid(keyMLA) || !valid(valueMLA) ||
      !valid(keyLength) || keyMLA <= ropeDim || keyLength < kvLoraRank + ropeDim) return null;
    const kdaInner = heads * kdaHeadDim;
    const convElements = 3 * (convKernel - 1) * kdaInner;
    const stateElements = heads * kdaHeadDim * kdaHeadDim;
    if (convElements > 0xffff_ffff || stateElements > 0xffff_ffff) return null;
    const recurrentStateBytes = trunkRecurrent * (convElements + stateElements) * 4;
    // llama.cpp allocates a K-only F16 latent cache for MLA (has_v = !hparams.is_mla() = false).
    const bytesPerToken = trunkKVHeadSum * keyLength * 2;
    const result: GgufKvCacheGeometry = { architecture, bytesPerToken, contextTokens: context, recurrentStateBytes };
    return isGgufKvCacheGeometry(result) ? result : null;
  }

  if (entries.some(([key, value]) => /\.(?:ssm|kda)\./u.test(key) ||
    /\.(?:nextn_predict_layers|full_attention_interval|attention\.(?:recurrent_layers|sliding_window[^.]*))$/u.test(key) && value !== 0) ||
    arrayEntries.length > 0) return null;
  const layers = n("block_count"), embedding = n("embedding_length"), heads = n("attention.head_count");
  const declaredHeads = n("attention.head_count_kv");
  const kvHeads = declaredHeads === undefined ? heads : declaredHeads, context = n("context_length");
  if (!valid(layers, 512) || !valid(embedding) || !valid(heads) || !valid(kvHeads) || heads % kvHeads !== 0 || !valid(context)) return null;
  const k = n("attention.key_length"), v = n("attention.value_length");
  const key = k === undefined ? embedding / heads : k, value = v === undefined ? embedding / heads : v;
  if (!valid(key) || !valid(value)) return null;
  const latent = n("attention.kv_lora_rank");
  if (latent !== undefined && latent !== 0 &&
    (!["mistral4", "mistral-large4"].includes(architecture) || !valid(latent) || kvHeads !== 1 || k === undefined || v === undefined || value !== latent || key < latent)) return null;
  const result = { architecture, bytesPerToken: layers * kvHeads * (key + value) * 2, contextTokens: context };
  return isGgufKvCacheGeometry(result) ? result : null;
}
