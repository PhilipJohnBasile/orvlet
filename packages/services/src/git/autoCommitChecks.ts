// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The check and validation checklist that run before an automatic commit (specs/auto-commit.md),
// shared by the per-turn commit and the plan-step commit.
import type { AutoCommitOutcome, AutoCommitSettings } from "@orvlet/shared";
import { runVerifyCommand, type CheckSandboxProvider } from "./verifyCommand.js";

export interface CommitChecksResult {
  checks: NonNullable<AutoCommitOutcome["checks"]>;
  /** Set when an item failed, timed out or could not run: nothing may be committed. */
  failure?: string;
}

/** Runs the check, then the checklist items in order; the first failure ends the run. */
export async function runCommitChecks(
  settings: AutoCommitSettings,
  workspace: { workspacePath: string; workspaceIdentity?: string },
  cwd: string,
  sandbox?: CheckSandboxProvider,
): Promise<CommitChecksResult> {
  const items = [
    ...(settings.verifyCommand ? [{ name: "check", command: settings.verifyCommand }] : []),
    ...(settings.checklist ?? []),
  ];
  const checks: CommitChecksResult["checks"] = items.map((item) => ({ name: item.name, status: "not-run" }));
  for (const [position, item] of items.entries()) {
    const checked = await runVerifyCommand(item.command, cwd, {
      workspace,
      ...(sandbox ? { sandbox } : {}),
      marker: { ORVLET_VERIFY: "1" },
    });
    checks[position] = {
      name: item.name,
      status: checked.ok ? "passed" : checked.refused ? "refused" : checked.timedOut ? "timed-out" : "failed",
      ...(checked.refused ? {} : { exitCode: checked.exitCode }),
    };
    if (!checked.ok) {
      const label = item.name === "check" && !settings.checklist?.length ? `The check "${item.command}"` : `The ${item.name} check`;
      return {
        checks,
        failure: checked.refused
          ? `${label} was not run: ${checked.refused} Nothing was committed.`
          : `${label} ${checked.timedOut ? "timed out" : `exited with code ${String(checked.exitCode)}`}; nothing was committed. ${checked.output.split("\n").slice(-3).join(" ").slice(0, 400)}`.trim(),
      };
    }
  }
  return { checks };
}
