interface ManualClaimReleaseRepo {
  get(automationId: string): Promise<{ workspaceKey: string } | null>;
  getRun(runId: string): Promise<{ workspaceKey: string } | null>;
  releaseManualClaim(automationId: string, workspaceKey: string, runId: string): Promise<void>;
}

interface ManualClaimReleaseParams {
  repo: ManualClaimReleaseRepo;
  automationId: string;
  runId: string;
  workspaceKey?: string;
  logError: (message: string) => void;
}

async function releaseManualClaimForSettledRun(params: ManualClaimReleaseParams): Promise<void> {
  const releaseWorkspaceKey =
    params.workspaceKey ??
    (await params.repo.getRun(params.runId).then((run) => run?.workspaceKey)) ??
    (await params.repo.get(params.automationId).then((automation) => automation?.workspaceKey));
  if (!releaseWorkspaceKey) {
    params.logError(
      `manual claim release skipped: workspaceKey missing automation=${params.automationId} runId=${params.runId}`,
    );
    return;
  }
  // scheduler restart / inFlight It may be received after losing main The reward is delayed manual
  // single-flight The lock must be used run Accounting or automation back to workspaceKey, Otherwise it will be stale and recycling.
  await params.repo.releaseManualClaim(params.automationId, releaseWorkspaceKey, params.runId);
}

export async function settleManualClaimForDispatchResult(
  params: ManualClaimReleaseParams & { ok: boolean },
): Promise<void> {
  // host ok Only say prompt accepted/queued, The real end host subscription
  // The receipt; scheduler It is only a failure, not to wait turn Time to Release manual claim.
  if (params.ok) return;
  await releaseManualClaimForSettledRun(params);
}
