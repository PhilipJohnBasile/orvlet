import { isLoopbackProviderBaseUrl } from "./loopback-host.js";

/** Exact co-resident model IDs served by the Nonian / Wisp Rook loopback wire protocol. */
export const NONIAN_CO_RESIDENT_MODEL_IDS = new Set([
  "nonian",
  "nonian-1.0",
  "nonian-standard",
  "nonian-mac",
  "nonian-concise",
]);

function isNonianOrRookCoResidentModelId(modelId: string | undefined): boolean {
  if (!modelId) return false;
  const normalized = modelId.toLowerCase();
  return normalized === "wisp-rook" || NONIAN_CO_RESIDENT_MODEL_IDS.has(normalized);
}

/** Nonian's chat and editor wire protocol applies to its exact public model IDs on loopback. */
export function isLoopbackNonian(modelId: string | undefined, baseUrl: string | null | undefined): boolean {
  return Boolean(modelId && NONIAN_CO_RESIDENT_MODEL_IDS.has(modelId.toLowerCase())) && isLoopbackProviderBaseUrl(baseUrl);
}

/** Nonian / legacy Rook chat and editor wire protocol on loopback. */
export function isLoopbackWispRook(modelId: string | undefined, baseUrl: string | null | undefined): boolean {
  return isNonianOrRookCoResidentModelId(modelId) && isLoopbackProviderBaseUrl(baseUrl);
}

export function nonianProtocol(modelId: string | undefined, baseUrl: string | null | undefined, templateId?: string | null) {
  if (!isLoopbackWispRook(modelId, baseUrl)) return undefined;
  return templateId === "nonian-product" || templateId === "wisp-rook-product" ? "product" : "gateway";
}

export function wispRookProtocol(modelId: string | undefined, baseUrl: string | null | undefined, templateId?: string | null) {
  return nonianProtocol(modelId, baseUrl, templateId);
}
