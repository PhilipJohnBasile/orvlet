import type { BashInput } from "@orvlet/contracts";

export interface BashAutoBackgroundPolicyOptions {
  /** Row #3402: timed-out shell commands in scheduled/automation runs hard-stop with failure instead of backgrounding. */
  readonly automationTurn?: boolean;
}

export function isBashAutoBackgroundEligible(
  input: BashInput,
  options?: BashAutoBackgroundPolicyOptions,
): boolean {
  if (input.run_in_background === true) return false;
  if (options?.automationTurn === true) return false;
  const command = input.command.trim();
  if (command.length === 0) return false;
  const firstToken = command.split(/\s+/u)[0];
  return firstToken !== "sleep";
}
