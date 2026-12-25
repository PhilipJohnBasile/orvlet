import type { TuiSubmitPromptResult } from "@orvlet/tui";
import type {
  DynamicWorkflowRunResumeErrorReason,
  DynamicWorkflowRunSessionSummary,
} from "@orvlet/contracts";
import type { CommandCenterDeps } from "../types.js";
import { splitArgs } from "../utils.js";

const DWF_USAGE = "Usage: /dwf [list|cancel [runId]|resume <runId>]";

/** The default line count for `/dwf list`; the server itself has an upper limit, so this only means "enough for one screen". */
const DWF_LIST_LIMIT = 20;

/**
 * The set of unfinished run states. Candidates for `/dwf cancel` without `runId` are:
 * pending ("not yet built") and running ("in flight"); both have something to stop;
 * completed / errored / stopped are already terminated, so cancelling them is meaningless.
 */
const IN_FLIGHT_STATUSES: readonly DynamicWorkflowRunSessionSummary["status"][] = [
  "pending",
  "running",
];

export async function handleDwfCommand(
  args: string,
  deps: CommandCenterDeps,
): Promise<TuiSubmitPromptResult> {
  const app = await deps.getApp();
  const [action = "list", runId] = splitArgs(args);

  if (action === "list") {
    if (!app.listDynamicWorkflowRuns) return unavailable(deps);
    const runs = await app.listDynamicWorkflowRuns({ limit: DWF_LIST_LIMIT });
    return respond(deps, formatRunList(runs));
  }

  if (action === "cancel") {
    return await handleCancel(runId, app, deps);
  }

  if (action === "resume") {
    if (!runId) return respond(deps, DWF_USAGE);
    if (!app.resumeWorkflowRun) return unavailable(deps);
    const result = await app.resumeWorkflowRun({ workId: runId });
    return respond(
      deps,
      result.ok
        ? `Resumed dynamic workflow run ${result.runId}.`
        : `Cannot resume ${runId}: ${describeResumeRejection(result.reason)} (${result.reason})${result.message === undefined ? "" : `\n${result.message}`}`,
    );
  }

  return respond(deps, DWF_USAGE);
}

async function handleCancel(
  runId: string | undefined,
  app: Awaited<ReturnType<CommandCenterDeps["getApp"]>>,
  deps: CommandCenterDeps,
): Promise<TuiSubmitPromptResult> {
  if (!app.cancelBackgroundTask) return unavailable(deps);

  let targetRunId = runId;
  if (!targetRunId) {
    // When runId is missing, a single in-flight run can be selected automatically; multiple candidates are listed so the user can choose one:
    // Cancelling wastes money and loses progress, and the cost of guessing wrong is uneven.
    if (!app.listDynamicWorkflowRuns) return respond(deps, DWF_USAGE);
    const runs = await app.listDynamicWorkflowRuns({ limit: DWF_LIST_LIMIT });
    const inFlight = runs.filter((run) => IN_FLIGHT_STATUSES.includes(run.status));
    if (inFlight.length === 0) {
      return respond(deps, "No in-flight dynamic workflow runs to cancel.");
    }
    if (inFlight.length > 1) {
      return respond(
        deps,
        [
          "Multiple in-flight dynamic workflow runs; pass the run id to cancel one:",
          ...inFlight.map((run) => `- ${formatRunLine(run)}`),
          "",
          "Usage: /dwf cancel <runId>",
        ].join("\n"),
      );
    }
    targetRunId = inFlight[0]!.runId;
  }

  // runId ≡ taskId: workflow run In the background of the task record is used runId and registered.
  const result = await app.cancelBackgroundTask(targetRunId);
  if (!result.cancelled) {
    const reason = result.reason ? `: ${result.reason}` : ".";
    return respond(deps, `Could not cancel ${targetRunId} (${result.status})${reason}`);
  }
  return respond(deps, `Cancelled dynamic workflow run ${targetRunId}.`);
}

function formatRunList(runs: DynamicWorkflowRunSessionSummary[]): string {
  if (runs.length === 0) {
    return "No dynamic workflow runs in this session.";
  }
  return [
    `Dynamic workflow runs (${runs.length}):`,
    ...runs.map((run) => `- ${formatRunLine(run)}`),
    "",
    "Use /dwf cancel <runId> or /dwf resume <runId>.",
  ].join("\n");
}

/**
 * one line = `runId · label · status · resumable · updated` + Failure after failure.
 *
 * `label` and `updatedAt` All of additive optional (The old server does not send these two keys: tag returns runId,
 * The whole period of time is overlooked. Less one column is degraded, not a mistake — never hide the whole line. label it is equal to runId when
 * Not repeated: The last line of the server is runId, The copy will be received.” dwfrun_x dwfrun_x".
 */
function formatRunLine(run: DynamicWorkflowRunSessionSummary): string {
  const columns = [run.runId];
  const label = run.label ?? run.runId;
  if (label !== run.runId) columns.push(label);
  // stopped With the reasons:`stopped/provider`.
  columns.push(run.stopReason === undefined ? run.status : `${run.status}/${run.stopReason}`);
  // resumable Directly printed service, not according to status + failureCode to redirect:
  // The two words are always unconformed one day, when it suggests that the order can be restored and rejected.
  if (run.resumable) columns.push("resumable");
  if (run.updatedAt !== undefined) columns.push(`updated ${formatUpdatedAt(run.updatedAt)}`);
  return `${columns.join(" · ")}${formatFailure(run)}`;
}

/**
 * epoch milliseconds → Time can be read in the local time zone ISO Style short format: the terminal user sees the time on his own machine,
 * while UTC of `Z` The backmark should be repaired in the mind every time it is locally examined.
 */
function formatUpdatedAt(updatedAt: number): string {
  const date = new Date(updatedAt);
  if (Number.isNaN(date.getTime())) return String(updatedAt);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatFailure(run: DynamicWorkflowRunSessionSummary): string {
  if (!run.failureCode && !run.failureMessage) return "";
  const code = run.failureCode ?? run.status;
  return run.failureMessage ? ` (${code}: ${run.failureMessage})` : ` (${code})`;
}

function describeResumeRejection(reason: DynamicWorkflowRunResumeErrorReason): string {
  switch (reason) {
    case "not_found":
      return "no such run in this session's journal";
    case "not_resumable":
      return "only a stopped run can be resumed (an errored run needs a corrected script via AmendWorkflow)";
    case "superseded":
      return "the run was stopped and superseded by an amended run; that successor is the live one";
    case "already_running":
      return "the run is already in flight";
    case "script_missing":
      return "the recorded run has no script to re-run";
    case "script_mismatch":
      return "the recorded script no longer matches its hash";
    case "compile_failed":
      return "the recorded script no longer compiles against the current workflow facade; rewrite it and use AmendWorkflow";
  }
}

function unavailable(deps: CommandCenterDeps): TuiSubmitPromptResult {
  return respond(deps, "Dynamic workflow runs are not available in this client.");
}

function respond(deps: CommandCenterDeps, response: string): TuiSubmitPromptResult {
  return {
    mode: deps.getMode?.(),
    response,
  };
}
