import type {
  BackgroundResultOriginMeta,
  DynamicWorkflowRunError,
  DynamicWorkflowRunStopReason,
  WorkflowNotificationMeta,
} from "@orvlet/contracts";
import type { ExecutableToolCall } from "../types.js";
import type { BackgroundTaskSnapshot } from "./background-tracker-contracts.js";
import { isRecord } from "./utils.js";
import { buildWorkflowReportsManifestSection, serializeWorkflowArtifact } from "./workflow-artifact.js";
import { buildWorkflowArtifactsManifestSection, toPublishedArtifactSummaries } from "./workflow-published-artifacts.js";
import { workflowTaskSubject, runtimeString } from "./background-tracker-status.js";

export type WorkflowTerminalRunStatus = "completed" | "errored" | "stopped";

/**
 * dwf The three final facts. only dwf That fast tape
 * `runStatus` / `stopReason` / `failure`(Port Contract `DynamicWorkflowRunSnapshot`); Old port or
 * stub When they are not issued, they are discounted by the general word of the tracker:`failed` → errored, `cancelled` → stopped (reason The absence,
 * by the caller registry Unfinished return undefined.
 */
export function workflowSnapshotTerminal(
  status: string,
  snapshot: BackgroundTaskSnapshot | undefined,
):
  | {
      runStatus: WorkflowTerminalRunStatus;
      stopReason?: DynamicWorkflowRunStopReason;
      failure?: DynamicWorkflowRunError;
    }
  | undefined {
  const record = snapshot === undefined ? undefined : (snapshot as Record<string, unknown>);
  const declared = record?.runStatus;
  const runStatus: WorkflowTerminalRunStatus | undefined =
    declared === "completed" || declared === "errored" || declared === "stopped"
      ? declared
      : status === "completed"
        ? "completed"
        : status === "failed"
          ? "errored"
          : status === "cancelled"
            ? "stopped"
            : undefined;
  if (runStatus === undefined) return undefined;
  const reason = record?.stopReason;
  const stopReason =
    runStatus === "stopped" &&
    (reason === "user" ||
      reason === "model" ||
      reason === "provider" ||
      reason === "interrupted" ||
      reason === "superseded")
      ? reason
      : undefined;
  const failure = isRecord(record?.failure)
    ? (record?.failure as unknown as DynamicWorkflowRunError)
    : undefined;
  return {
    runStatus,
    ...(stopReason === undefined ? {} : { stopReason }),
    ...(failure === undefined ? {} : { failure }),
  };
}

const WORKFLOW_NOTIFICATION_SUMMARY_MAX_CHARS = 500;
const WORKFLOW_NOTIFICATION_RESULT_MAX_CHARS = 4_000;
const WORKFLOW_NOTIFICATION_ERROR_MAX_CHARS = 2_000;

/**
 * workflow run Finally announced workflow originMeta (Included manifest The load). CreateWorkflow / ResumeWorkflowRun
 * Two entrance co-structions, all made here: title and summary The source (`workflowTaskSubject`), The cargo is only**Finally and
 * Photo at present**Time to carry (not end) / lost No quick photos → The entire field is absent GUI Return to the naked title line.
 */
export function buildWorkflowNotificationOriginMeta(
  toolCall: ExecutableToolCall,
  taskId: string,
  status: string,
  snapshot: BackgroundTaskSnapshot | undefined,
  output: Record<string, unknown> | undefined,
): BackgroundResultOriginMeta {
  const subject = workflowTaskSubject(toolCall, taskId, snapshot, output);
  const workflowNotification = buildWorkflowTerminalNotification(status, subject, snapshot);
  return {
    backgroundSource: "workflow",
    title: subject,
    workId: taskId,
    ...(workflowNotification ? { workflowNotification } : {}),
  };
}

/**
 * Fast facts → terminal Distinguish the branch manifest The load.
 *
 * Only in three terminals ( completed / failed / cancelled)and to be made when there is.`lost`(Immediate and non-final
 * All back `undefined` — the lack of cargo GUI return to the current status title line, rather than lie a empty shell. **usage/tokens the launch
 * Unknown time**(Only in memory projections), so only bring durationMs, tokens left to GUI rendering time runId to check.
 */
function buildWorkflowTerminalNotification(
  status: string,
  summary: string,
  snapshot: BackgroundTaskSnapshot | undefined,
): WorkflowNotificationMeta | undefined {
  const terminalStatus = workflowTerminalNotificationStatus(status);
  if (terminalStatus === undefined || snapshot === undefined) return undefined;

  const terminal = workflowSnapshotTerminal(status, snapshot);
  const meta: Extract<WorkflowNotificationMeta, { kind: "terminal" }> = {
    kind: "terminal",
    status: terminal?.runStatus ?? terminalStatus,
    ...(terminal?.stopReason === undefined ? {} : { stopReason: terminal.stopReason }),
    summary: summary.slice(0, WORKFLOW_NOTIFICATION_SUMMARY_MAX_CHARS),
  };

  // Product: the scripts’ arbitrary top return value, unified sequence — `resultTruncated` the presence is local
  // The full amount run id / GetWorkflowRun can be. resultForm and serializeWorkflowArtifact The cross is matched:
  // string As is ( prose), The rest JSON.stringify (json).
  const outputValue = snapshot && "output" in snapshot ? snapshot.output : undefined;
  const serialized = serializeWorkflowArtifact(outputValue);
  if (serialized !== undefined) {
    if (serialized.length > WORKFLOW_NOTIFICATION_RESULT_MAX_CHARS) {
      meta.result = serialized.slice(0, WORKFLOW_NOTIFICATION_RESULT_MAX_CHARS);
      meta.resultTruncated = true;
    } else {
      meta.result = serialized;
    }
    meta.resultForm = typeof outputValue === "string" ? "prose" : "json";
  }

  const error = snapshot && "error" in snapshot ? runtimeString(snapshot.error) : undefined;
  if (error !== undefined) meta.error = error.slice(0, WORKFLOW_NOTIFICATION_ERROR_MAX_CHARS);

  // The progressive product carries all three ends: one in the dead 12 one ask on run It is still done 11 one ask of work.
  const reports = buildWorkflowReportsManifestSection(workflowSnapshotReports(snapshot));
  if (reports !== undefined) meta.reports = reports;

  // The user’s product chips This is the notification chips of
  // **The only**The data source: hydration Cold recovery to it shared of zod If you don’t have a key, it’s the same chips permanently
  // The three ends are all carried, reasoned with reports.
  const artifactsSection = buildWorkflowArtifactsManifestSection(workflowSnapshotArtifacts(snapshot));
  if (artifactsSection !== undefined) {
    meta.artifacts = artifactsSection.artifacts;
    if (artifactsSection.artifactsTruncated) meta.artifactsTruncated = true;
  }

  const durationMs = workflowNotificationDurationMs(snapshot);
  if (durationMs !== undefined) meta.durationMs = durationMs;

  return meta;
}

/**
 * The tracker end status → manifest Three final words (`failed` → errored, `cancelled` → stopped); The final ( running / lost and back undefined (Not carrying
 * Take the carrier. – Take the car `runStatus` And when it comes to it (see) workflowSnapshotTerminal).
 */
function workflowTerminalNotificationStatus(
  status: string,
): "completed" | "errored" | "stopped" | undefined {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "errored";
    case "cancelled":
      return "stopped";
    default:
      return undefined;
  }
}

/** `completedAt - startedAt`, Both are ready and not limited to non-negative numbers (or the entire field is absent). */
function workflowNotificationDurationMs(snapshot: BackgroundTaskSnapshot): number | undefined {
  const startedAt =
    "startedAt" in snapshot && snapshot.startedAt instanceof Date
      ? snapshot.startedAt.getTime()
      : undefined;
  const completedAt =
    "completedAt" in snapshot && snapshot.completedAt instanceof Date
      ? snapshot.completedAt.getTime()
      : undefined;
  if (startedAt === undefined || completedAt === undefined) return undefined;
  const durationMs = completedAt - startedAt;
  return Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : undefined;
}

/**
 * quickly on the picture dwf progressive production.`BackgroundTaskSnapshot` It is a common type ( bash / subagent / legacy
 * workflow / dwf Each one, only dwf that has `reports`, So according to `in` Strength rather than confirmation.
 * Form-like defence check: the entrance of this route comes from the port to be achieved, and the quick picture is a cross-packing contract.
 */
/**
 * quickly on the picture dwf Screenshots (absolute path). shortening methods and {@link workflowSnapshotReports} The same amount
 * (`in` Not to say:`BackgroundTaskSnapshot` There are four units, only dwf This is the key, the shape is again
 * once again typeof — the snapshot is a cross-blank contract, old port / stub maybe not to take it.
 */
export function workflowSnapshotScriptPath(
  snapshot: BackgroundTaskSnapshot | undefined,
): string | undefined {
  if (snapshot === undefined || !("scriptPath" in snapshot)) return undefined;
  return typeof snapshot.scriptPath === "string" && snapshot.scriptPath.length > 0
    ? snapshot.scriptPath
    : undefined;
}

export function workflowSnapshotReports(
  snapshot: BackgroundTaskSnapshot | undefined,
): readonly unknown[] | undefined {
  if (snapshot === undefined || !("reports" in snapshot)) return undefined;
  return Array.isArray(snapshot.reports) ? snapshot.reports : undefined;
}

/**
 * quickly on the picture dwf **User Product**(`artifact.*` Production is published, not `output` The Return Value (the Return Values)
 * and {@link workflowSnapshotReports} The same amount (`in` Not to say:`BackgroundTaskSnapshot` It is four
 * United, only dwf the key has this), the shape again defensive analysis — photo is a package contract.
 */
export function workflowSnapshotArtifacts(
  snapshot: BackgroundTaskSnapshot | undefined,
): ReturnType<typeof toPublishedArtifactSummaries> {
  if (snapshot === undefined || !("artifacts" in snapshot)) return undefined;
  return toPublishedArtifactSummaries(snapshot.artifacts);
}
