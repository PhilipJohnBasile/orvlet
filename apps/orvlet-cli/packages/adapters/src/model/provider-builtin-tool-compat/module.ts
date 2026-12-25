/**
 * Module manifest for `provider-builtin-tool-compat` (adapters layer).
 */
export const providerBuiltinToolCompatModule = {
  id: "provider-builtin-tool-compat",
  requires: [],
  provides: ["provider-builtin-tool-compat"],
  publicEntrypoints: ["contract.ts"],
} as const;
