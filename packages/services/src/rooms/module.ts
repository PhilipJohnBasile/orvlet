/**
 * rooms module manifest (specs/model-rooms.md): conversations between models, owned by the Local Host.
 * Must stay consistent with architecture-policy.yaml; only contract.ts is exposed externally.
 */
export const roomsModule = {
  id: "rooms",
  requires: ["shared", "rpc", "services"],
  provides: ["room-service"],
  publicEntrypoints: ["contract.ts"],
} as const;
