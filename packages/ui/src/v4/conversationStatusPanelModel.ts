import type { GitRepositorySummary } from "@orvlet/shared";
import type {
  BackgroundWorkSummary,
  GoalState,
  PlanState,
  RunningSubagentSummary,
  ToolCallRow,
  WorkflowRunState,
} from "@orvlet/shared/orvlet-protocol-v4";
import { extractPlanToolCallContent, getPlanDirectoryTitle } from "@/lib/planToolCall.js";
import { workflowRunStepCounts } from "@/v4/workflowRunCardJoin.js";

export interface ConversationStatusPanelGitModel {
  branchName: string | null;
  headRefType: GitRepositorySummary["headRefType"];
  dirtyFileCount: number;
  added: number;
  removed: number;
  ahead: number;
  behind: number;
  isClean: boolean;
}

export interface ConversationStatusPanelPlanModel {
  items: PlanState["items"];
  displayItems: PlanState["items"];
  completedCount: number;
  waitingCount: number;
  totalCount: number;
}

export interface ConversationStatusPanelSessionPlanItem {
  rowId: number;
  toolCallId: string;
  markdown: string;
  title?: string;
  planFilePath?: string;
}

export interface ConversationStatusPanelSessionPlansModel {
  items: ConversationStatusPanelSessionPlanItem[];
}

export interface ConversationStatusPanelRunningSubagent extends RunningSubagentSummary {
  controlWorkId?: string;
  cancellable?: boolean;
}

/**
 * Workflows: a dividing line.
 *
 * The fields are triangular, because three facts can each be absent: `status` / `nodesSettled` / `nodesTotal` from
 * the `workflowRuns` projection; `title` / `startedAt` from the background task's statistical metadata; `workId` /
 * `cancellable`, which appears only while the Stop task is running in the background. **A missing field means absence,
 * not 0 or empty** -- the rendering layer uses this line to decide whether a status word/step count, duration availability, and whether it can be stopped exist; a false
 * 0/0 would show as "no step running" in `buildRunningWorkflowRuns`.
 */
export interface ConversationStatusPanelWorkflowRun {
  /** Identity and React key; when passed down a level, the two are replaced by workId (≡). */
  runId: string;
  /** The line is not pointed to (no details page/tab available); it equals the project run when there is no toolCallId. */
  toolCallId?: string;
  /** The run exists but has no support; there is no downward line. */
  status?: "pending" | "running";
  nodesSettled?: number;
  nodesTotal?: number;
  /**
   * Display name. **`title ≡ workId` means "Unnamed"**, and the rendering
   * layer replaces it with the i18n fallback name: the `workflowTaskSubject`
   * chain eventually falls back to taskId (≡ runId ≡ workId), and projects
   * copy the description into the title — the title being exactly the same
   * id is the only reliable unnamed signal.
   * The model does not make this replacement ( i18n It is not a model level, only guaranteed title as revealed.
   */
  title?: string;
  startedAt?: number;
  /** Whether to show the stop control button; only show it when work is still running (finished work has nothing to cancel). */
  workId?: string;
  cancellable?: boolean;
}

/**
 * Intent to open the details page for "which run". The host resolves the workspace identity; the panel has no scope awareness
 * (same as the tool card handler, there is no second open route).
 *
 * Lives in the model file rather than the component: the composer signature (`resolveSoleRunningWorkflowRunTarget`)
 * produces the panel in the same shape; the component layer takes the type from the model, not the reverse dependency.
 */
export interface ConversationStatusPanelWorkflowRunTarget {
  runId: string;
  toolCallId: string;
  workflowName?: string;
}

/**
 * Panel → open intent. `toolCallId` may be null (no details page tab). The name is only present sometimes:
 * when `title ≡ runId` it is an unnamed run, as happens when the core of workflowTaskSubject falls back to taskId; using the runId
 * directly as the tab label is worse than the usual fallback name. The panel lines and composer logo are shared directly with this conversation.
 */
export function workflowRunOpenTarget(
  run: ConversationStatusPanelWorkflowRun,
): ConversationStatusPanelWorkflowRunTarget | null {
  if (!run.toolCallId) return null;
  return {
    runId: run.runId,
    toolCallId: run.toolCallId,
    ...(run.title && run.title !== run.runId ? { workflowName: run.title } : {}),
  };
}

export interface ConversationStatusPanelModel {
  hasContent: boolean;
  git: ConversationStatusPanelGitModel | null;
  goal: GoalState | null;
  sessionPlans: ConversationStatusPanelSessionPlansModel | null;
  plan: ConversationStatusPanelPlanModel | null;
  runningBashWorks: BackgroundWorkSummary[];
  runningSubagentWorks: ConversationStatusPanelRunningSubagent[];
  runningWorkflowRuns: ConversationStatusPanelWorkflowRun[];
}

interface BuildConversationStatusPanelModelInput {
  isOfficeMode?: boolean;
  gitSummary?: GitRepositorySummary | null;
  gitDirtyFileCount?: number;
  gitWorktreeChangeSummary?: { added: number; removed: number } | null;
  goal?: GoalState | null;
  sessionPlans?: readonly ToolCallRow[];
  workspacePath?: string;
  plan?: PlanState | null;
  backgroundWorks?: readonly BackgroundWorkSummary[];
  runningSubagents?: readonly RunningSubagentSummary[];
  workflowRuns?: readonly WorkflowRunState[];
}

function buildGitModel({
  gitSummary,
  gitDirtyFileCount = 0,
  gitWorktreeChangeSummary,
}: Pick<
  BuildConversationStatusPanelModelInput,
  "gitSummary" | "gitDirtyFileCount" | "gitWorktreeChangeSummary"
>): ConversationStatusPanelGitModel | null {
  if (!gitSummary?.isGitAvailable || !gitSummary.isRepository) {
    return null;
  }
  const added = gitWorktreeChangeSummary?.added ?? 0;
  const removed = gitWorktreeChangeSummary?.removed ?? 0;
  // v4 creates the Git model whenever there is a Git repository, causing a clean repo
  // Also mounts the top-right status card; the old ChatView only shows Git tools when the worktree has changes.
  if (added + removed <= 0) {
    return null;
  }
  const isClean =
    !gitSummary.isDirty &&
    gitDirtyFileCount === 0 &&
    added === 0 &&
    removed === 0 &&
    gitSummary.ahead === 0;

  return {
    branchName: gitSummary.branchName,
    headRefType: gitSummary.headRefType,
    dirtyFileCount: gitDirtyFileCount,
    added,
    removed,
    ahead: gitSummary.ahead,
    behind: gitSummary.behind,
    isClean,
  };
}

function buildPlanModel(plan: PlanState | null | undefined) {
  if (!plan || plan.items.length === 0) {
    return null;
  }
  const completed = plan.items.filter((item) => item.status === "completed");
  return {
    items: plan.items,
    // Reordering makes a completed Todo jump from its original position to the end of the list, disrupting TodoWrite
    // snapshot is the authoritative order. Here the original grouping is fully preserved; only the renderer handles scrolling and state styling.
    displayItems: plan.items,
    completedCount: completed.length,
    waitingCount: plan.items.length - completed.length,
    totalCount: plan.items.length,
  };
}

function buildSessionPlansModel(
  rows: readonly ToolCallRow[] | undefined,
  workspacePath: string | undefined,
): ConversationStatusPanelSessionPlansModel | null {
  if (!rows?.length) return null;
  const items = rows
    .filter(
      (row) =>
        row.toolName === "ExitPlanMode" &&
        (row.status === "success" || row.status === "error" || row.status === "cancelled"),
    )
    .toSorted((left, right) => right.rowId - left.rowId)
    .flatMap((row) => {
      const content = extractPlanToolCallContent(row, workspacePath ?? "");
      if (!content.markdown) return [];
      const title = getPlanDirectoryTitle(content.markdown);
      return [
        {
          rowId: row.rowId,
          toolCallId: row.toolCallId,
          markdown: content.markdown,
          ...(title ? { title } : {}),
          ...(content.planFilePath ? { planFilePath: content.planFilePath } : {}),
        },
      ];
    });
  return items.length > 0 ? { items } : null;
}

/**
 * Workflows category: the link between an activity run and a workflow background task is **workId ≡ runId**.
 *
 * This equation is not a guess; the schema states it explicitly (`backgroundWorkSummarySchema`'s
 * kind annotation and `backgroundResultOriginMetaSchema`'s "workflow" note); so joining on the primary key
 * is correct, with no need to show a repeated identity.
 *
 * Either side may be absent independently; handling an absence is based on the **meaning of the field**, not cut by the work's status:
 * - `title` / `startedAt` are metadata for the work regardless of status, so always take them. If work goes to resultPending
 *   and loses them, the run line that is still running falls back to the i18n name and loses the time—a purely visual failure.
 * - `workId` / `cancellable` are prerequisites for Stop, **given only while the work is still running**: a finished work
 *   has nothing to cancel, so keeping the button would be a Stop that does nothing.
 * - run exists, work absent: still render (state and steps are its own facts), just without title/name/time/Stop.
 * - work exists, run absent: it means the CLI is too old to expose `workflowRuns`, so only title/name/time/Stop
 *   are shown. That line, **added after run support**, has no place in the start order, and inserting it in the middle is equivalent to creation order.
 *   The reason for all of this is: **the cancel entry must not disappear under any circumstances**; the lower layer only accepts running
 *   work—no longer-running or finished work has nothing to operate on, so showing it would be a dead line.
 */
function buildRunningWorkflowRuns(
  runs: readonly WorkflowRunState[] | undefined,
  workflowWorkByWorkId: ReadonlyMap<string, BackgroundWorkSummary>,
): ConversationStatusPanelWorkflowRun[] {
  const rows: ConversationStatusPanelWorkflowRun[] = [];
  const joinedWorkIds = new Set<string>();
  for (const run of runs ?? []) {
    // pending is also active: the run is already running, it just has not sent the first token yet; hiding it is the same as giving the user a false impression
    // An empty window is visible between "workflow is started" and "the panel appears".
    if (run.status !== "pending" && run.status !== "running") continue;
    const work = workflowWorkByWorkId.get(run.runId);
    if (work) joinedWorkIds.add(run.runId);
    rows.push({
      runId: run.runId,
      ...(run.toolCallId ? { toolCallId: run.toolCallId } : {}),
      status: run.status,
      // Number and chat compact cards come from the same source (the only real one now): workflowRunCardJoin.ts.
      ...workflowRunStepCounts(run),
      ...(work ? { title: work.title, startedAt: work.startedAt } : {}),
      ...(work?.status === "running"
        ? {
            workId: work.workId,
            // stoppable by default, together with Agent The same amount `!== false`: It can stop without giving the button worse than by the way.
            cancellable: work.cancellable !== false,
          }
        : {}),
    });
  }
  // ordered = projected runs ordered = Start sequence, the model is not ordered; re-arrangement will allow the panel line to jump in position every time the projection is updated.
  for (const [workId, work] of workflowWorkByWorkId) {
    if (joinedWorkIds.has(workId) || work.status !== "running") continue;
    rows.push({
      runId: workId,
      workId,
      title: work.title,
      startedAt: work.startedAt,
      cancellable: work.cancellable !== false,
    });
  }
  return rows;
}

/**
 * composer logo target: running state of this session,**specifically**
 * the workflow run whose detail page it intends to open when returning it; otherwise null, and the logo falls back to the capsule.
 *
 * The conditions are determined for these reasons: Terminal / zero agents
 * — the logs are their only entry point, and they are hidden directly;
 * the workflow one — 2 or more are the user's; `toolCallId` — the lowest
 * level (work exists, run does not) and the previous CLI run has no
 * openable detail page, in sync with the panel line "not pointed at";
 * returning the capsule to Stop still works.
 * The entry point is produced by `buildConversationStatusPanelModel`: the logo and the capsule share the same live operating value.
 */
export function resolveSoleRunningWorkflowRunTarget(
  model: Pick<
    ConversationStatusPanelModel,
    "runningBashWorks" | "runningSubagentWorks" | "runningWorkflowRuns"
  >,
): ConversationStatusPanelWorkflowRunTarget | null {
  if (model.runningBashWorks.length > 0 || model.runningSubagentWorks.length > 0) return null;
  if (model.runningWorkflowRuns.length !== 1) return null;
  return workflowRunOpenTarget(model.runningWorkflowRuns[0]!);
}

export function buildConversationStatusPanelModel(
  input: BuildConversationStatusPanelModelInput,
): ConversationStatusPanelModel {
  const git = input.isOfficeMode ? null : buildGitModel(input);
  const goal = input.goal ?? null;
  const sessionPlans = buildSessionPlansModel(input.sessionPlans, input.workspacePath);
  const plan = buildPlanModel(input.plan);
  const runningBashWorks: BackgroundWorkSummary[] = [];
  const workflowWorkByWorkId = new Map<string, BackgroundWorkSummary>();
  const subagentControlByChildSessionId = new Map<string, BackgroundWorkSummary | null>();
  for (const work of input.backgroundWorks ?? []) {
    if (work.kind === "workflow") {
      // "workflow"(workflow run)has been with bash The same list Terminals Later, it is to keep the recorded error point of the stop entrance;
      // Now it has its own Workflows The division, so**only**by workId ≡ runId entered workflow The connection table.
      // stayed runningBashWorks I let the same one run It appears once in both divisions.
      //
      // This one**received running Before the door**: The title and the start time are over work It is effective (see
      // buildRunningWorkflowRuns The distinction is explained, status The judgment remains there according to the field. workId is
      // The main key, repeated is upward damage, not making disagreements.
      workflowWorkByWorkId.set(work.workId, work);
      continue;
    }
    if (work.status !== "running") continue;
    if (work.kind === "bash") {
      runningBashWorks.push(work);
    } else if (work.kind === "subagent" && work.childSessionId) {
      // Directorate Projects Agent After the show, the old backgroundWorks of workId/cancellable
      // No connection again, resulting in Stop The entrance disappears. only accepted childSessionId accurate matching; repeating or
      // When the identity is missing, it is preferable not to show control, not to guess and stop the mistake tasks according to the title, time.
      const existing = subagentControlByChildSessionId.get(work.childSessionId);
      subagentControlByChildSessionId.set(
        work.childSessionId,
        existing === undefined ? work : null,
      );
    }
  }
  const runningSubagentWorks: ConversationStatusPanelRunningSubagent[] = (
    input.runningSubagents ?? []
  ).map((subagent) => {
    const controlWork = subagentControlByChildSessionId.get(subagent.childSessionId);
    if (!controlWork) return subagent;
    return {
      ...subagent,
      controlWorkId: controlWork.workId,
      cancellable: controlWork.cancellable !== false,
    };
  });
  const projectedChildSessionIds = new Set(
    runningSubagentWorks.map((subagent) => subagent.childSessionId),
  );
  for (const [childSessionId, controlWork] of subagentControlByChildSessionId) {
    if (!controlWork || projectedChildSessionIds.has(childSessionId)) continue;
    // backgroundWorks It is accurate childSessionId of running The fact, but
    // subagents cold/live The short window of the projection transmission may be temporarily missing; the old model will Agent Control of
    // All is hidden. here with only identity authority work Complete the same control, repeated identity still refuses to guess.
    runningSubagentWorks.push({
      agentId: controlWork.workId,
      childSessionId,
      controlWorkId: controlWork.workId,
      subagentType: "subagent",
      title: controlWork.title,
      status: controlWork.blocked ? "blocked" : "running",
      startedAt: controlWork.startedAt,
      cancellable: controlWork.cancellable !== false,
    });
  }

  const runningWorkflowRuns = buildRunningWorkflowRuns(input.workflowRuns, workflowWorkByWorkId);

  return {
    git,
    goal,
    sessionPlans,
    plan,
    runningBashWorks,
    runningSubagentWorks,
    runningWorkflowRuns,
    hasContent: Boolean(
      git ||
      goal ||
      sessionPlans ||
      plan ||
      runningBashWorks.length > 0 ||
      runningSubagentWorks.length > 0 ||
      runningWorkflowRuns.length > 0,
    ),
  };
}
