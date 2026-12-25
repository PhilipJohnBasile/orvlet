// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// `world.gate(step, summary)` (specs/workflow-approval-gates.md): the driver side of a human release gate.
import { WorkflowError } from "@orvlet/dynamic-workflow";

/** The human release behind `world.gate`; only a person's allow resolves true. */
export type WorkflowGatePort = (request: { step: string; summary: string }) => Promise<boolean>;

/** Asks the person to release a step's output; resolves only on their allow (fail closed otherwise). */
export async function worldGate(gate: WorkflowGatePort | undefined, args: unknown[]): Promise<{ released: true }> {
  const [step, summary] = args;
  if (args.length !== 2 || typeof step !== "string" || typeof summary !== "string" || !step.trim()) {
    throw new WorkflowError("DriverError", "world.gate takes a step name and a summary, both strings.");
  }
  if (!gate) throw new WorkflowError("DriverError", "world.gate is not available here (no one to release the output).");
  if (!(await gate({ step: step.trim(), summary }))) {
    throw new WorkflowError("DriverError", `The output of "${step.trim()}" was not released; the steps that use it did not run.`);
  }
  return { released: true };
}
