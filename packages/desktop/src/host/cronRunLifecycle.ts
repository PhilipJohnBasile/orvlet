import type { OrvletAutomationRunOutcome, OrvletAutomationTrigger } from "@orvlet/shared/automation-types";

interface CronRunLifecycleRepo {
  settleRunTerminalOutcome?(params: {runId:string;automationId:string;workspaceKey:string;taskId?:string;
    outcome:Exclude<OrvletAutomationRunOutcome,"running">;error?:string}):Promise<void>;
  ensureRunClaimed(params: {
    runId: string;
    automationId: string;
    workspaceKey: string;
    scheduledAt: number | null;
    trigger: OrvletAutomationTrigger;
  }): Promise<void>;
  markRunOutcome(runId: string, outcome: OrvletAutomationRunOutcome, error?: string): Promise<void>;
  markRunDispatch(params: {
    runId: string;
    dispatchStatus: "failed_to_dispatch";
    error: string;
  }): Promise<void>;
  touchManualClaim(automationId: string, workspaceKey: string, runId: string): Promise<void>;
  releaseManualClaim(automationId: string, workspaceKey: string, runId: string): Promise<void>;
}

interface CronRunLifecycleIdentity {
  taskId?: string;
  runId: string;
  automationId: string;
  workspaceKey: string;
  scheduledAt: number | null;
  trigger: OrvletAutomationTrigger;
}

type LogWarn = (message: string, error: unknown) => void;

const MANUAL_CLAIM_HEARTBEAT_MS = 60_000;

export function startManualClaimHeartbeat(
  params: Pick<CronRunLifecycleIdentity, "automationId" | "runId" | "workspaceKey"> & {
    repo: Pick<CronRunLifecycleRepo, "touchManualClaim">;
    logWarn: LogWarn;
    intervalMs?: number;
  },
): { dispose(): void } {
  const timer = setInterval(() => {
    void params.repo
      .touchManualClaim(params.automationId, params.workspaceKey, params.runId)
      .catch((error) =>
        params.logWarn(
          `Renewal of rental manual automation claim failed automation=${params.automationId} runId=${params.runId}`,
          error,
        ),
      );
  }, params.intervalMs ?? MANUAL_CLAIM_HEARTBEAT_MS);
  return { dispose: () => clearInterval(timer) };
}

export async function recordCronRunOutcomeBestEffort(
  params: CronRunLifecycleIdentity & {
    repo: CronRunLifecycleRepo;
    outcome: OrvletAutomationRunOutcome;
    error?: string;
    logWarn: LogWarn;
  },
): Promise<void> {
  try {
    await params.repo.ensureRunClaimed(params);
    await params.repo.markRunOutcome(params.runId, params.outcome, params.error);
  } catch (error) {
    params.logWarn(
      `Write back the time task operation results fail automation=${params.automationId} runId=${params.runId}`,
      error,
    );
  }
}

async function releaseManualClaimBestEffort(
  params: Pick<CronRunLifecycleIdentity, "automationId" | "runId" | "workspaceKey"> & {
    repo: Pick<CronRunLifecycleRepo, "releaseManualClaim">;
    logWarn: LogWarn;
  },
): Promise<void> {
  try {
    await params.repo.releaseManualClaim(params.automationId, params.workspaceKey, params.runId);
  } catch (error) {
    params.logWarn(
      `Released manual automation claim failed automation=${params.automationId} runId=${params.runId}`,
      error,
    );
  }
}

/** Delivery failure cleaning never covers the original holding of the calling party dispatch error. */
export async function settleManualDispatchFailureBestEffort(
  params: CronRunLifecycleIdentity & {
    repo: CronRunLifecycleRepo;
    dispatchError: unknown;
    logWarn: LogWarn;
  },
): Promise<void> {
  const errorMessage =
    params.dispatchError instanceof Error
      ? params.dispatchError.message
      : String(params.dispatchError);
  try {
    await params.repo.markRunDispatch({
      runId: params.runId,
      dispatchStatus: "failed_to_dispatch",
      error: errorMessage,
    });
  } catch (error) {
    params.logWarn(
      `Write back manual automation The failure of the failure automation=${params.automationId} runId=${params.runId}`,
      error,
    );
  }
  await releaseManualClaimBestEffort(params);
}

/** manual claim covered queue Waiting and turn Execution is only released after the real end. */
export async function settleCronRunTerminalOutcome(
  params: CronRunLifecycleIdentity & {
    repo: CronRunLifecycleRepo;
    outcome: Exclude<OrvletAutomationRunOutcome, "running">;
    error?: string;
    logWarn: LogWarn;
  },
): Promise<void> {
  if (params.repo.settleRunTerminalOutcome) {
    try { await params.repo.settleRunTerminalOutcome(params); }
    catch(error) { params.logWarn(`Scheduled terminal settlement failed runId=${params.runId}`, error); }
    return;
  }
  await recordCronRunOutcomeBestEffort(params);
  if (params.trigger !== "manual") return;
  await releaseManualClaimBestEffort(params);
}

/** A task ID and path do not identify a remote session owner. */
export function matchesCronRunCompletion(expected: {
  taskId:string;expectedInputId:string;workspacePath:string;workspaceIdentity?:string;remoteSessionId?:string;
}, result: {
  taskId:string;inputId?:string;workspacePath?:string;workspaceIdentity?:string;remoteSessionId?:string;
}):boolean {
  return result.taskId === expected.taskId && result.inputId === expected.expectedInputId &&
    (result.workspaceIdentity?.trim() || result.workspacePath) === (expected.workspaceIdentity?.trim() || expected.workspacePath) &&
    result.remoteSessionId === expected.remoteSessionId;
}
