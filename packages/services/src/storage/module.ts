/**
 * storage module list: backs the "Storage Management" page for disk-usage scanning and cleanup.
 * Must stay consistent with architecture-policy.yaml; only contract.ts is exposed externally.
 */
export const storageModule = {
  id: "storage",
  requires: ["shared", "rpc", "services"],
  provides: ["storage-service"],
  publicEntrypoints: ["contract.ts"],
} as const;
