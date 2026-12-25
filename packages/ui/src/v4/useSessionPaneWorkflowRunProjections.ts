// Workflow-run projections for SessionPane (extracted from SessionPane.tsx, row 3494).
// Journal summaries plus the run/graph/draft/pending-question join maps derived from
// the snapshot's workflow runs and row window; no pane state is read or written.
import { useMemo } from "react";
import type { ConversationRow, WorkflowRunState } from "@orvlet/shared/orvlet-protocol-v4";
import { useWorkflowRunJournalSummaries } from "@/hooks/useWorkflowRunJournalSummaries.js";
import { buildWorkflowDraftByToolCallId } from "@/v4/workflowDraftJoin.js";
import {
  buildWorkflowGraphByToolCallId,
  buildWorkflowRunByRunId,
  buildWorkflowRunByToolCallId,
  buildWorkflowRunPendingQuestionsByRunId,
} from "@/v4/workflowRunCardJoin.js";
import {
  WORKFLOW_RUN_DIRECTORY_LIMIT,
  countEndedWorkflowRuns,
  workflowRunDirectoryRefreshKey,
} from "@/v4/workflowRunDirectoryModel.js";

export interface SessionPaneWorkflowRunProjectionsInput {
  sessionId: string | null;
  readOnly: boolean;
  live: boolean;
  workflowRuns: readonly WorkflowRunState[] | undefined;
  rowsWindow: readonly ConversationRow[] | undefined;
}

export function useSessionPaneWorkflowRunProjections({
  sessionId,
  readOnly,
  live,
  workflowRuns,
  rowsWindow,
}: SessionPaneWorkflowRunProjectionsInput) {
  // Tool cards -> workflow runs: the authority source is each workflow run's toolCallId
  // (the schema documentation notes it as the link key connecting the tool card to the details page).
  // In v4 tool output only formatCreateWorkflowModelContent text is retained; structured fields are absent.
  //
  // Not just runId: the run status card itself renders status text and step counts, so connect once and summarize.
  // After reboot, projections are no longer empty: CLI replays the journal through the same reducer.
  //
  // `limit` and `refreshKey` serve the task list footer count for "Closed workflows (N)":
  // - Reuses the same limit constant as the run directory page so the footer count matches the directory view.
  // - Triggers the same derivation function (run count + settled count), keeping the footer freshness aligned with the directory page.
  const workflowRunJournalSummaries = useWorkflowRunJournalSummaries({
    sessionId,
    // When reading transcripts (e.g. dynamic workflow actor or subagent), SessionPane is also mounted.
    // In read-only mode, do not query workflow runs to avoid querying the parent session's journal.
    enabled: !readOnly,
    live,
    limit: WORKFLOW_RUN_DIRECTORY_LIMIT,
    refreshKey: workflowRunDirectoryRefreshKey(workflowRuns),
  });
  const endedWorkflowRunCount = useMemo(
    () => countEndedWorkflowRuns(workflowRunJournalSummaries),
    [workflowRunJournalSummaries],
  );
  const workflowRunByToolCallId = useMemo(
    () => buildWorkflowRunByToolCallId(workflowRuns),
    [workflowRuns],
  );
  // runId The key source table: ResumeWorkflowRun Access to the tool ( display with runId, projected
  // toolCallId by trans resume Following the original CreateWorkflow and the resume to be toolCallId not found).
  const workflowRunByRunId = useMemo(
    () => buildWorkflowRunByRunId(workflowRuns),
    [workflowRuns],
  );
  // Started toolCallId → Statistical map: the picture is run The characteristics,
  // Three sources run The maps come to this table to get the map. the line window is built again and rebuilt with the window.
  const workflowGraphByToolCallId = useMemo(
    () => buildWorkflowGraphByToolCallId(rowsWindow),
    [rowsWindow],
  );
  // Workflow tools → Location of the draft: draft number and
  // "Behind it is a update of the text” all can be read only from the line, the line window is built once again, with the window rebuilt.
  const workflowDraftByToolCallId = useMemo(
    () => buildWorkflowDraftByToolCallId(rowsWindow),
    [rowsWindow],
  );
  // Workflow Notification manifest Upgrading Articles Waiting→Answered The checklist ( runId → stoped qid The collection).
  const workflowRunPendingQuestionsByRunId = useMemo(
    () => buildWorkflowRunPendingQuestionsByRunId(workflowRuns),
    [workflowRuns],
  );
  return {
    workflowRunJournalSummaries,
    endedWorkflowRunCount,
    workflowRunByToolCallId,
    workflowRunByRunId,
    workflowGraphByToolCallId,
    workflowDraftByToolCallId,
    workflowRunPendingQuestionsByRunId,
  };
}
