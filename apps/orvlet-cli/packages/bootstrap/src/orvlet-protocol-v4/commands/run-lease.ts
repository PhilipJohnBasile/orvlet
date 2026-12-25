// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The sendText side of Host run admission (specs/role-budget-administration.md, "Run admission"): a
// policy-admitted run adds its tool limits to the turn, must start now, and the handler that started
// the turn owns the lease and finishes it exactly once when the turn ends.
import type { RunAdmissionLease } from "../command-inbox-types.js";

export function mergeLeaseDisallowlist(own: readonly string[] | undefined, lease: RunAdmissionLease | undefined): string[] | undefined {
  if (!lease?.toolDisallowlist?.length) return own ? [...own] : undefined;
  return [...new Set([...(own ?? []), ...lease.toolDisallowlist])];
}

export function claimLeaseForTurn(
  lease: RunAdmissionLease | undefined,
  started: { completion?: Promise<unknown>; admission: { kind: string } },
): void {
  if (!lease || !started.completion || started.admission.kind === "queued") return;
  lease.claimed = true;
  void started.completion.then(
    () => lease.finish("completed"),
    () => lease.finish("failed"),
  );
}
