import type { TurnHeaderRow, WorkflowNotificationMeta } from "@orvlet/shared/orvlet-protocol-v4";
import type { WorkflowRunCardSummary } from "@/ToolCallBlocks/fileSummaryTypes.js";

/**
 * Completed-card analysis: this round is not "the main agent digested a
 * **completed** Workflow Notification" for that round. Pure function; same shell as `resolveWorkflowTurnDigests`.
 *
 * Only three things must hold: the background result, the source is workflow, and the load is terminal with `status === "completed"`.
 * failed / cancelled do not paint a card (the notification line has already said error; some product chips are hung); upgrade notifications, mass wheels (load)
 * the absence of the whole; bash / subagent no notification is not.
 *
 * Product list **notification load**: it is still cold when persistence is notified; it is also projected / journaled only above it
 * Number of subtitles, output, sign spec.
 */
export type WorkflowTerminalNotification = Extract<WorkflowNotificationMeta, { kind: "terminal" }>;

export interface WorkflowTurnCompletion {
  runId: string;
  /** The title (CLI side of `workflowTaskSubject`), not localized, sharing the same source as the notification `primaryText`. */
  name: string;
  /** The wall-clock time in the notification; when absent, the "time" is written as `—`. */
  durationMs?: number;
  artifacts: NonNullable<WorkflowTerminalNotification["artifacts"]>;
  /** The shuttle side is truncated (over 8 or filtered) — the flowing numbers may therefore be under-reported. */
  artifactsTruncated: boolean;
  /** Projects are connected and run; the absence of 8 eviction at the entry limit means three cells `—`, none ⤢. Restart no longer leaves it absent: CLI cold from journal, return to the projection. */
  summary: WorkflowRunCardSummary | undefined;
}

export function resolveWorkflowTurnCompletion(
  header: TurnHeaderRow | undefined,
  join: { byRunId?: ReadonlyMap<string, WorkflowRunCardSummary> },
): WorkflowTurnCompletion | undefined {
  if (header?.origin !== "backgroundResult") return undefined;
  const originMeta = header.originMeta;
  if (originMeta?.backgroundSource !== "workflow") return undefined;
  const notification = originMeta.workflowNotification;
  if (notification?.kind !== "terminal" || notification.status !== "completed") return undefined;
  const name = originMeta.title.trim();
  if (name.length === 0) return undefined;
  return {
    runId: originMeta.workId,
    name,
    ...(notification.durationMs === undefined ? {} : { durationMs: notification.durationMs }),
    artifacts: notification.artifacts ?? [],
    artifactsTruncated: notification.artifactsTruncated === true,
    summary: join.byRunId?.get(originMeta.workId),
  };
}
