// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { CommandAck, CommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";
import type { CommandInboxHost, RunAdmissionDecision, RunAdmissionLease } from "./command-inbox-types.js";

/**
 * Host run admission for one command (specs/role-budget-administration.md, "Run admission"): the
 * owning Local Host checks the person's role, run budgets and the learner policy. A failure to ask
 * fails closed. Called by the CommandInbox inside its per-session admission gate.
 */
export async function askRunAdmission(
  host: CommandInboxHost,
  envelope: CommandEnvelope,
  revisionAtDecision: number,
): Promise<{ kind: "ack"; ack: CommandAck } | { kind: "allow"; lease: RunAdmissionLease | undefined }> {
  if (!host.admitRun) return { kind: "allow", lease: undefined };
  let admitted: RunAdmissionDecision | null;
  try {
    admitted = await host.admitRun(envelope);
  } catch (error) {
    admitted = {
      verdict: "reject",
      reasonCode: "policy.unavailable",
      message: `The run policy on this Mac could not be checked, so the message was not started: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (admitted?.verdict === "reject") {
    return {
      kind: "ack",
      ack: { commandId: envelope.commandId, status: "rejected", reasonCode: admitted.reasonCode, message: admitted.message, revisionAtDecision },
    };
  }
  return { kind: "allow", lease: admitted?.lease };
}
