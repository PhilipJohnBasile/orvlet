/**
 * engine-builds module manifest (specs/agent-built-inference-engines.md): bespoke engine-build runs
 * owned by the Local Host. Must stay consistent with architecture-policy.yaml; only contract.ts is
 * exposed externally.
 */
export const engineBuildsModule = {
  id: "engine-builds",
  requires: ["shared", "services"],
  provides: ["engine-build-service"],
  publicEntrypoints: ["contract.ts", "hostContract.ts"],
} as const;
