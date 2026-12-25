import { askUserQuestionAsyncToolEntry } from "./ask-user-question-async.js";
import type { ToolEntry } from "../types.js";
import { readToolEntry } from "./read.js";
import { writeToolEntry } from "./write.js";
import { presentToolEntry } from "./present.js";
import { publishHtmlPageToolEntry } from "./publish-html-page.js";
import { previewHtmlPageToolEntry } from "./preview-html-page.js";
import { canvasToolEntry } from "./canvas.js";
import { whiteboardToolEntry } from "./whiteboard.js";
import { answerCardToolEntry } from "./answer-card.js";
import { requestPermissionsToolEntry } from "./request-permissions.js";
import { requestSecretToolEntry } from "./request-secret.js";
import { createDocumentToolEntry } from "./create-document.js";
import { editDocumentElementsToolEntry } from "./edit-document-elements.js";
import { editToolEntry } from "./edit.js";
import { notebookEditToolEntry } from "./notebook-edit.js";
import { editFilesBatchEntry } from "./edit-files-batch.js";
import { applyPatchToolEntry } from "./apply-patch.js";
import { hashlineEditToolEntry } from "./hashline-edit.js";
import { resolveConflictsToolEntry } from "./resolve-conflicts.js";
import { securityScanToolEntry } from "./security-scan.js";
import { securityBaselineToolEntry } from "./security-baseline.js";
import { securityTraceToolEntry } from "./security-trace.js";
import { securityHistoryToolEntry } from "./security-history.js";
import { securityFindingToolEntry } from "./security-finding.js";
import { securityValidateToolEntry } from "./security-validate.js";
import { securityReviewToolEntry } from "./security-review.js";
import { securityTriageToolEntry } from "./security-triage.js";
import { securityCompareToolEntry } from "./security-compare.js";
import { securityReportToolEntry } from "./security-report.js";
import { securityHardeningToolEntry } from "./security-hardening.js";
import { securityExportToolEntry } from "./security-export.js";
import { scamReviewToolEntry } from "./scam-review.js";
import { campaignChangeFileToolEntry, campaignReportToolEntry } from "./campaign-workbench.js";
import { merchantFeedsToolEntry } from "./merchant-feeds.js";
import { bashToolEntry } from "./bash.js";
import { jsToolEntry } from "./node-repl.js";
import { runCodeToolEntry } from "./run-code.js";
import { runRoutineToolEntry, saveRoutineToolEntry } from "./routines.js";
import { chronicleSearchToolEntry } from "./chronicle-search.js";
import { browserMemorySearchToolEntry } from "./browser-memory-search.js";
import { globToolEntry } from "./glob.js";
import { grepToolEntry } from "./grep.js";
import { webFetchToolEntry } from "./webfetch.js";
import { webSearchToolEntry } from "./websearch.js";
import { imageSearchToolEntry } from "./imagesearch.js";
import { chartToolEntry } from "./chart.js";
import { agentToolEntry, taskToolEntry } from "./agent.js";
import { skillToolEntry } from "./skill.js";
import { todoReadToolEntry, todoWriteToolEntry } from "./todo.js";
import {
  cronCreateToolEntry,
  cronDeleteToolEntry,
  cronListToolEntry,
  cronUpdateToolEntry,
} from "./cron.js";
import { enterPlanModeToolEntry, exitPlanModeToolEntry } from "./plan-mode.js";
import { askUserQuestionToolEntry } from "./ask-user-question.js";
import { sendMessageToolEntry } from "./send-message.js";
import { respondToCoordinatorToolEntry } from "./respond-to-coordinator.js";
import { submitResultToolEntry } from "./submit-result.js";
import { submitOutputToolEntry } from "./submit-output.js";
import { escalateToolEntry } from "./escalate.js";
import { resolveWorkflowQuestionToolEntry } from "./resolve-workflow-question.js";
import { taskOutputToolEntry } from "./task-output.js";
import { taskStopToolEntry } from "./task-stop.js";
import { listAgentsToolEntry } from "./list-agents.js";
import { teamBoardToolEntry, teamChannelToolEntry } from "./team.js";
import { teamDispatchToolEntry } from "./team-dispatch.js";
import { csvFanoutToolEntry } from "./csv-fanout.js";
import { teamElectToolEntry } from "./team-elect.js";
import { waitToolEntry } from "./wait.js";
import { calculateToolEntry } from "./calculate.js";
import { monitorToolEntry } from "./monitor.js";
import { readSessionContextToolEntry } from "./read-session-context.js";
import { reviewCommentResolveToolEntry } from "./review-comment-resolve.js";
import { searchSessionsToolEntry } from "./search-sessions.js";
import { googleWorkspaceExportToolEntry } from "./google-workspace-export.js";
import { applyGoogleEditToolEntry, proposeGoogleEditToolEntry, readGoogleSelectionToolEntry } from "./google-workspace-edit.js";
import { knowledgeSearchToolEntry } from "./knowledge-search.js";
import { codeMapToolEntry } from "./code-map.js";
import { specGraphToolEntries } from "./spec-graph.js";
import { previewMockupToolEntry } from "./mockup-preview.js";
import { writePlanSummaryToolEntry } from "./plan-summary.js";
import { engineBuildToolEntry } from "./engine-build.js";
import { inspectImageToolEntry } from "./inspect-image.js";
import { createMotionToolEntry, editMotionToolEntry, readMotionToolEntry } from "./motion.js";
import { generateImageToolEntry } from "./generate-image.js";
import { generateMediaToolEntry } from "./generate-media.js";
import { userTerminalReadToolEntry } from "./user-terminal-read.js";
import { conveneCouncilToolEntry } from "./model-council.js";
import { askAdvisorToolEntry } from "./ask-advisor.js";
import { markChapterToolEntry } from "./session-chapters.js";
import { dismissSuggestedTaskToolEntry, suggestTaskToolEntry } from "./suggested-task.js";
import { amendWorkflowToolEntry } from "./amend-workflow.js";
import { createWorkflowToolEntry } from "./create-workflow.js";
import { saveWorkflowToolEntry } from "./save-workflow.js";
import { listSavedWorkflowsToolEntry } from "./list-saved-workflows.js";
import { listModelsToolEntry } from "./list-models.js";
import { evalWorkflowSnippetToolEntry } from "./eval-workflow-snippet.js";
import { listWorkflowRunsToolEntry } from "./list-workflow-runs.js";
import { getWorkflowRunToolEntry } from "./get-workflow-run.js";
import { resumeWorkflowRunToolEntry } from "./resume-workflow-run.js";

export const builtInTools: ToolEntry[] = [
  readToolEntry,
  // Source-bound crop/rotate/zoom of image files, Read's authority (specs/iterative-image-inspection.md).
  inspectImageToolEntry,
  writeToolEntry,
  presentToolEntry,
  // Agent-published sandboxed HTML pages and pre-publish offscreen preview (specs/visual-replies.md, row 3187, WS-1C).
  previewHtmlPageToolEntry,
  publishHtmlPageToolEntry,
  // Living documents both the agent and the user edit (specs/canvases.md, row 2708).
  canvasToolEntry,
  // The shared drawn board the agent and the user edit (specs/whiteboard-shared-board.md, row 2370).
  whiteboardToolEntry,
  // Mid-turn command sandbox access, always the user's choice (specs/request-permissions-tool.md).
  requestPermissionsToolEntry,
  // The agent asks the user for a named secret; the model only gets a reference (specs/agent-secret-requests.md, row 3127).
  requestSecretToolEntry,
  // Office, PDF and LaTeX output (specs/document-skills.md).
  createDocumentToolEntry,
  editDocumentElementsToolEntry,
  editToolEntry,
  // Jupyter notebooks (specs/patch-and-structural-edit-tools.md, "NotebookEdit").
  notebookEditToolEntry,
  // Offered only to models trained on the patch format (specs/patch-and-structural-edit-tools.md).
  applyPatchToolEntry,
  editFilesBatchEntry,
  // Offered only to models set to hashline edits (specs/hashline-edits.md).
  hashlineEditToolEntry,
  bashToolEntry,
  globToolEntry,
  grepToolEntry,
  // Read-only workspace inspection, offered with the Full prompt profile
  // (specs/merge-conflicts.md, specs/security-scan.md).
  resolveConflictsToolEntry,
  securityScanToolEntry,
  // Writes the security baseline file; asks like Edit (specs/security-scan.md).
  securityBaselineToolEntry,
  // Threat-model-driven finding validation (specs/security-finding-validation.md): two read-only
  // tools, the ledger writer (asks like Edit), the sandboxed validation runner (asks like Bash) and
  // the user's review (always asks the user).
  securityTraceToolEntry,
  securityHistoryToolEntry,
  securityFindingToolEntry,
  securityValidateToolEntry,
  securityReviewToolEntry,
  // Security workflows (specs/security-workflows.md): read-only triage and scan comparison, reports,
  // hardening portfolio and issue export. Writes and exports ask the user.
  securityTriageToolEntry,
  securityCompareToolEntry,
  securityReportToolEntry,
  securityHardeningToolEntry,
  securityExportToolEntry,
  // Evidence-based scam review of user-selected content; read-only, acts on nothing it
  // reviews (specs/scam-review.md).
  scamReviewToolEntry,
  // Campaign measurement from user-supplied exports and a reviewed change file the user imports
  // (specs/campaign-workbench.md); the change file asks every time.
  campaignReportToolEntry,
  campaignChangeFileToolEntry,
  // Product comparison and cart drafts from merchant feed files; never buys (specs/merchant-feed-cart.md).
  merchantFeedsToolEntry,
  webFetchToolEntry,
  webSearchToolEntry,
  // Images from the configured search backend (specs/image-search.md) and a deterministic chart
  // written like Edit (specs/chart-tool.md), offered to every model including custom providers.
  imageSearchToolEntry,
  chartToolEntry,
  todoReadToolEntry,
  todoWriteToolEntry,
  cronCreateToolEntry,
  cronListToolEntry,
  cronUpdateToolEntry,
  cronDeleteToolEntry,
  enterPlanModeToolEntry,
  exitPlanModeToolEntry,
  askUserQuestionToolEntry,
  askUserQuestionAsyncToolEntry,
  sendMessageToolEntry,
  respondToCoordinatorToolEntry,
  submitResultToolEntry,
  submitOutputToolEntry,
  // actor The upgrade channel. and submit_result Completely compatible with:
  // The port is registered ( includeEscalate), `tools:"none"` by Under workflow_child of allowlist
  // Remove the logic to save back actor the assumption disallow — the most
  // likely to hit the unpredictable wall actor it is exactly
  // The one the author has not labeled.
  escalateToolEntry,
  taskOutputToolEntry,
  taskStopToolEntry,
  listAgentsToolEntry,
  teamBoardToolEntry,
  teamChannelToolEntry,
  teamDispatchToolEntry,
  // One subagent per CSV row (specs/subagent-delegation-controls.md).
  csvFanoutToolEntry,
  teamElectToolEntry,
  // Watches a background command line by line (specs/monitor-tool.md).
  monitorToolEntry,
  waitToolEntry,
  calculateToolEntry,
  readSessionContextToolEntry,
  searchSessionsToolEntry,
  reviewCommentResolveToolEntry,
  googleWorkspaceExportToolEntry,
  // In-place Google edits; registered with includeGoogleWorkspaceEdit (specs/google-workspace-in-place-edit.md).
  readGoogleSelectionToolEntry,
  proposeGoogleEditToolEntry,
  applyGoogleEditToolEntry,
  knowledgeSearchToolEntry,
  codeMapToolEntry,
  // Living spec graph (specs/spec-graph.md): read and written through the workspace file-system port.
  ...specGraphToolEntries,
  // Before/after HTML mockups in the chat (specs/mockup-preview.md): a read-only check of files in the git-ignored scratch folder.
  previewMockupToolEntry,
  // The finished plan's summary, used as the pull request description (specs/plan-pr-summary.md).
  writePlanSummaryToolEntry,
  engineBuildToolEntry,
  // Editable animated explainers on the owning Host; registered with includeMotion (specs/editable-motion.md).
  createMotionToolEntry,
  editMotionToolEntry,
  readMotionToolEntry,
  generateImageToolEntry,
  generateMediaToolEntry,
  // The user's integrated terminal, read-only; registered with includeUserTerminal.
  userTerminalReadToolEntry,
  askAdvisorToolEntry,
  conveneCouncilToolEntry,
  markChapterToolEntry,
  // Career and what-if cards with a constrained format; desktop main tasks only
  // (specs/intelligent-answers.md, "Constrained card generation").
  answerCardToolEntry,
  suggestTaskToolEntry,
  dismissSuggestedTaskToolEntry,
  agentToolEntry,
  taskToolEntry,
  skillToolEntry,
  jsToolEntry,
  // Programmatic tool calling (specs/programmatic-tool-calling.md); registered with includeRunCode.
  runCodeToolEntry,
  // Routines: save and replay browser and computer-use actions (specs/routines.md).
  saveRoutineToolEntry,
  runRoutineToolEntry,
  // Chronicle screen memory search, macOS (specs/chronicle-screen-memory.md).
  chronicleSearchToolEntry,
  // Browser memory of the built-in browser (specs/browser-memory.md).
  browserMemorySearchToolEntry,
  createWorkflowToolEntry,
  amendWorkflowToolEntry,
  // Definition of Saving: Writing Side gate and CreateWorkflow The associate ( alwaysAsk), No side read gate.
  saveWorkflowToolEntry,
  // workflow Experimental Channels created: Sync, Read-only v1), completely instantly.
  evalWorkflowSnippetToolEntry,
  // run two read-only tools in the interior: always-on, none gate. They do
  // not enter WORKFLOW_CHILD_DISALLOWED_TOOLS —
  // The reason for this prohibition is CreateWorkflow of alwaysAsk in the child runtime No windows to play, read-only queries do not apply.
  listWorkflowRunsToolEntry,
  getWorkflowRunToolEntry,
  // run : same as the two read-only inner tools run_id Key, port detection failure equals), but it is
  // Execution of language — alwaysAsk non-yolo must not (cancelled it is the
  // user’s obvious stop decision, resurrection must first ask),
  // Therefore, it must enter WORKFLOW_CHILD_DISALLOWED_TOOLS (child yolo No window can be opened GetWorkflowRun after that: run The tools list/get/resume The neighbor.
  resumeWorkflowRunToolEntry,
  // Upgrade the main agent side of the question: with the above three run
  // the tools of family —
  // The same dwf run Port and the same amount typeof Discover failure. with their differences points on the bottom: it enters actor session
  // The list is banned ( bootstrap of workflowActorToolPolicy), The subsidiary may not respond to the owner’s representative.
  resolveWorkflowQuestionToolEntry,
  // The list of definitions (with the above two) run The tools are two things: history, this is running things. Same thing as read-only, nothing gate.
  listSavedWorkflowsToolEntry,
  // Model Directory: Same as read-only, none gate The discovery, serving CreateWorkflow / AmendWorkflow of
  // `subagent_model`. Not to enter WORKFLOW_CHILD_DISALLOWED_TOOLS
  // — the reason for this prohibition is alwaysAsk in child no windows to
  // play, read-only queries do not apply.
  listModelsToolEntry,
  // workflowToolEntry,
];
