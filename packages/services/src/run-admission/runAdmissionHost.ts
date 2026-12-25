// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The Local Host side of run admission (specs/role-budget-administration.md, "Run admission";
// specs/guardian-learner-profiles.md, "Enforcement"). One answer per command that starts a run: the
// learner policy of this Mac first (it never reserves anything), then the role and run budget of the
// person a relayed member message names. A refusal never leaves a reservation behind.
import type {
  OrvletAdmitRunRequestParams,
  OrvletAdmitRunResponse,
  OrvletSettleRunRequestParams,
  OrvletSettleRunResponse,
  OrvletWorkspaceRef,
} from "@orvlet/shared";
import { guardianRunAdmission, minuteOfDay } from "@orvlet/shared/guardian-policy";
import type { GuardianHost } from "../guardian/guardianService.js";
import type { RoleBudgetHost } from "../role-budget/roleBudgetService.js";

export interface RunAdmissionHost {
  admit(request: OrvletAdmitRunRequestParams & { workspace: OrvletWorkspaceRef }): Promise<OrvletAdmitRunResponse>;
  settle(request: OrvletSettleRunRequestParams & { workspace: OrvletWorkspaceRef }): Promise<OrvletSettleRunResponse>;
}

export function createRunAdmissionHost(options: {
  roleBudget: RoleBudgetHost;
  guardian: GuardianHost;
  /** The task's effective output style, or null when it cannot be read. */
  taskOutputStyle(ref: { taskId: string; workspacePath: string; workspaceIdentity?: string }): Promise<string | null>;
  now?: () => Date;
}): RunAdmissionHost {
  const now = options.now ?? (() => new Date());
  return {
    async admit(request) {
      const toolDisallowlist = new Set<string>();
      let requireMemoryOff = false;
      let startNowOnly = false;
      const learner = await options.guardian.admissionPolicy();
      if (learner) {
        const style =
          learner.policy.controls.study === "required"
            ? await options.taskOutputStyle({
                taskId: request.sessionId,
                workspacePath: request.workspace.workspacePath,
                ...(request.workspace.workspaceIdentity ? { workspaceIdentity: request.workspace.workspaceIdentity } : {}),
              })
            : null;
        const decision = guardianRunAdmission(learner.policy, { minuteOfDay: minuteOfDay(now()), taskOutputStyle: style }, learner.guardianName);
        if (decision.verdict === "reject") return decision;
        for (const tool of decision.toolDisallowlist) toolDisallowlist.add(tool);
        requireMemoryOff = decision.requireMemoryOff;
        startNowOnly = decision.startNowOnly;
      }
      let reservationId: string | undefined;
      if (request.principal) {
        const admitted = await options.roleBudget.admitRun({ personId: request.principal.personId, requestId: request.requestId });
        if (admitted.verdict === "reject") return admitted;
        reservationId = admitted.reservationId;
      }
      return {
        verdict: "allow",
        ...(reservationId ? { reservationId } : {}),
        ...(toolDisallowlist.size ? { toolDisallowlist: [...toolDisallowlist] } : {}),
        ...(startNowOnly ? { startNowOnly: true } : {}),
        ...(requireMemoryOff ? { requireMemoryOff: true } : {}),
      };
    },
    settle: (request) =>
      options.roleBudget.settleRun({
        reservationId: request.reservationId,
        outcome: request.outcome,
        ...(request.actualTokens !== undefined ? { actualTokens: request.actualTokens } : {}),
      }),
  };
}
