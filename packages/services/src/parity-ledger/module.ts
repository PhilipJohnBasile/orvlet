// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * parity-ledger module manifest (specs/project-parity-ledger.md).
 * Must stay consistent with architecture-policy.yaml; only contract.ts is exposed externally.
 */
export const parityLedgerModule = {
  id: "parity-ledger",
  requires: ["shared", "rpc", "services"],
  provides: ["parity-ledger-service"],
  publicEntrypoints: ["contract.ts"],
} as const;
