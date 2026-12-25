/**
 * Module manifest for `provider-tool-rounds` (core runtime app layer).
 */
export const providerToolRoundsModule = {
  id: "provider-tool-rounds",
  requires: ["orvlet-cli"],
  provides: ["provider-tool-rounds"],
  publicEntrypoints: ["contract.ts"],
} as const;
