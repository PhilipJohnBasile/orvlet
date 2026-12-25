// The control `load` params of `orvlet engine load` (specs/orvlet-engine-runtime-parity.md). Pure.
/** The parsed `load` settings these helpers read (structural, so this module does not import the argument parser). */
interface LoadSettings {
  kvBits?: number;
  draftModel?: string;
  draftTokens?: number;
  parallel?: number;
  flashAttention?: "auto" | "on" | "off";
  prefillChunk?: number;
  adapter?: string;
  keepLoaded?: boolean;
  idleSeconds?: number;
  preset?: string;
  model?: string;
  context?: number;
}

/** The load settings in the shared schema's shape (without context and residency). Pure. */
export function engineLoadOptions(parsed: LoadSettings): Record<string, unknown> {
  return {
    ...(parsed.kvBits !== undefined ? { kvBits: parsed.kvBits } : {}),
    ...(parsed.draftModel !== undefined ? { draftModel: parsed.draftModel } : {}),
    ...(parsed.draftTokens !== undefined ? { draftTokens: parsed.draftTokens } : {}),
    ...(parsed.parallel !== undefined ? { parallel: parsed.parallel } : {}),
    ...(parsed.flashAttention !== undefined ? { flashAttention: parsed.flashAttention } : {}),
    ...(parsed.prefillChunk !== undefined ? { prefillChunk: parsed.prefillChunk } : {}),
    ...(parsed.adapter !== undefined ? { adapter: parsed.adapter } : {}),
  };
}

/** The control `load` params (specs/orvlet-engine-runtime-parity.md, "Residency set at load or by a request"). Pure. */
export function engineLoadParams(parsed: LoadSettings): Record<string, unknown> {
  const residency = {
    ...(parsed.keepLoaded ? { keepLoaded: true } : {}),
    ...(parsed.idleSeconds !== undefined ? { idleUnloadSeconds: parsed.idleSeconds } : {}),
  };
  if (parsed.preset !== undefined) return { preset: parsed.preset, ...residency };
  return {
    model: parsed.model,
    ...(parsed.context ? { contextTokens: parsed.context } : {}),
    ...engineLoadOptions(parsed),
    ...residency,
  };
}
