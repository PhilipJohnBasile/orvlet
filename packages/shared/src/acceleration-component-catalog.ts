/**
 * Reviewed model acceleration component catalog and core catalog types
 * (specs/acceleration-component-provenance-row3250.md).
 * Pure data & types only; zero imports from sibling files to prevent cycles.
 */
import { z } from "zod";

export const ACCELERATION_COMPONENT_IDS = [
  "dflash2",
  "native-mtp",
  "gemma4-assistant",
  "dspark",
  "hybrid-ane-gpu",
  "external-draft",
] as const;
export const accelerationComponentIdSchema = z.enum(ACCELERATION_COMPONENT_IDS);
export type AccelerationComponentId = z.infer<typeof accelerationComponentIdSchema>;

export const accelerationComponentChannelSchema = z.enum(["stable", "preview", "nightly"]);
export type AccelerationComponentChannel = z.infer<typeof accelerationComponentChannelSchema>;

export const accelerationComponentStorageSchema = z.enum(["standalone", "companion", "embedded", "builtin"]);
export type AccelerationComponentStorage = z.infer<typeof accelerationComponentStorageSchema>;

export const accelerationComponentSelectionFieldSchema = z.enum([
  "draftModel",
  "mtpAssistant",
  "mtpDepth",
  "hybridAcceleration",
]);
export type AccelerationComponentSelectionField = z.infer<typeof accelerationComponentSelectionFieldSchema>;

export const accelerationComponentTermsScopeSchema = z.enum([
  "companion-card",
  "companion-files",
  "repository",
  "bundled-engine",
]);
export type AccelerationComponentTermsScope = z.infer<typeof accelerationComponentTermsScopeSchema>;

export interface AccelerationComponentCompanionTerms {
  readonly licenseId: string;
  readonly termsVersion: string;
  readonly scope: AccelerationComponentTermsScope;
  readonly summary: string;
  readonly url: string;
  readonly requiresConsent: boolean;
  readonly evidenceSha256: string;
  readonly acceptanceKey: string;
}

export interface AccelerationComponentRelease {
  readonly version: string;
  readonly tag: string;
  readonly revision: string;
  readonly channel: AccelerationComponentChannel;
  readonly publishedAt: string;
  readonly artifactUrl: string;
  readonly artifactSha256: string;
  readonly sizeBytes: number;
  readonly manifestFileName: string;
}

export interface AccelerationComponentCatalogEntry {
  readonly id: AccelerationComponentId;
  readonly name: string;
  readonly familyLabel: string;
  readonly description: string;
  readonly storage: AccelerationComponentStorage;
  readonly selectionField: AccelerationComponentSelectionField;
  readonly sourceUrl: string;
  readonly platforms: readonly string[];
  readonly supportedFormats: readonly ("mlx" | "gguf")[];
  readonly compatibleModelHints: readonly string[];
  readonly requiresEmbeddedMtpHead?: boolean;
  readonly companionTerms?: AccelerationComponentCompanionTerms;
  readonly releases: readonly AccelerationComponentRelease[];
}

export const ACCELERATION_COMPONENT_CATALOG: readonly AccelerationComponentCatalogEntry[] = [
  {
    id: "dflash2", name: "DFlash 2", familyLabel: "Diffusion drafter",
    description: "Acquire a companion through Model Library, then choose it in Orvlet Engine load options.",
    storage: "companion", selectionField: "draftModel",
    sourceUrl: "https://github.com/incoai/splash", platforms: ["darwin-arm64"],
    supportedFormats: ["mlx"], compatibleModelHints: [], releases: [],
  },
  {
    id: "native-mtp", name: "Native MTP", familyLabel: "Embedded multi-token prediction",
    description: "Set the MTP depth in Orvlet Engine load options for an admitted checkpoint.",
    storage: "embedded", selectionField: "mtpDepth",
    sourceUrl: "https://github.com/PhilipJohnBasile/orvlet", platforms: ["darwin-arm64"],
    supportedFormats: ["mlx", "gguf"], compatibleModelHints: [], requiresEmbeddedMtpHead: true, releases: [],
  },
  {
    id: "gemma4-assistant", name: "Gemma 4 Assistant", familyLabel: "Assistant / EAGLE-3",
    description: "Acquire the assistant through Model Library and choose it in Orvlet Engine load options.",
    storage: "companion", selectionField: "mtpAssistant",
    sourceUrl: "https://huggingface.co/google", platforms: ["darwin-arm64"],
    supportedFormats: ["mlx", "gguf"], compatibleModelHints: [], releases: [],
  },
  {
    id: "dspark", name: "DSpark", familyLabel: "Speculative drafter",
    description: "Acquire the drafter through Model Library and choose it in Orvlet Engine load options.",
    storage: "companion", selectionField: "draftModel",
    sourceUrl: "https://github.com/PhilipJohnBasile/orvlet", platforms: ["darwin-arm64"],
    supportedFormats: ["mlx"], compatibleModelHints: [], releases: [],
  },
  {
    id: "hybrid-ane-gpu", name: "Hybrid ANE + GPU", familyLabel: "Core ML and Metal",
    description: "Use the Hybrid ANE + GPU controls in Orvlet Engine to configure this built-in execution path.",
    storage: "builtin", selectionField: "hybridAcceleration",
    sourceUrl: "https://github.com/PhilipJohnBasile/orvlet", platforms: ["darwin-arm64"],
    supportedFormats: ["mlx"], compatibleModelHints: [], releases: [],
  },
  {
    id: "external-draft", name: "External draft model", familyLabel: "Speculative drafter",
    description: "Use a local Model Library checkpoint as a draft model in the selected runtime’s load options.",
    storage: "companion", selectionField: "draftModel",
    sourceUrl: "https://github.com/PhilipJohnBasile/orvlet", platforms: ["darwin-arm64"],
    supportedFormats: ["mlx", "gguf"], compatibleModelHints: [], releases: [],
  },
];

export function findAccelerationComponentCatalogEntry(
  id: AccelerationComponentId,
  catalog: readonly AccelerationComponentCatalogEntry[] = ACCELERATION_COMPONENT_CATALOG,
): AccelerationComponentCatalogEntry {
  const entry = catalog.find((item) => item.id === id);
  if (!entry) throw new Error(`Unknown acceleration component ${id}.`);
  return entry;
}
