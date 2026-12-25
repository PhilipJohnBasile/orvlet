/**
 * herd module manifest (specs/herd.md): terminal agents owned by the Local Host.
 * Must stay consistent with architecture-policy.yaml; only contract.ts is exposed externally.
 */
export const herdModule = {
  id: "herd",
  requires: ["shared", "rpc", "services"],
  provides: ["herd-service", "herd-pane-service"],
  publicEntrypoints: ["contract.ts", "paneContract.ts"],
} as const;
