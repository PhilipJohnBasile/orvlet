import { ANSWER_CARD_TOOL_NAME } from "@orvlet/shared/answer-card-tool";
import {
  AMEND_WORKFLOW_TOOL_NAME,
  CREATE_WORKFLOW_TOOL_NAME,
  EVAL_WORKFLOW_SNIPPET_TOOL_NAME,
  GET_WORKFLOW_RUN_TOOL_NAME,
  LIST_MODELS_TOOL_NAME,
  LIST_SAVED_WORKFLOWS_TOOL_NAME,
  LIST_WORKFLOW_RUNS_TOOL_NAME,
  RESOLVE_WORKFLOW_QUESTION_TOOL_NAME,
  RESUME_WORKFLOW_RUN_TOOL_NAME,
  SAVE_WORKFLOW_TOOL_NAME,
  REVIEW_COMMENT_RESOLVE_TOOL_NAME,
  SEARCH_SESSIONS_TOOL_NAME,
  KNOWLEDGE_SEARCH_TOOL_NAME,
  CODE_MAP_TOOL_NAME,
  ENGINE_BUILD_TOOL_NAME,
  GOOGLE_WORKSPACE_EXPORT_TOOL_NAME,
  GOOGLE_WORKSPACE_EDIT_TOOL_NAMES,
  GENERATE_IMAGE_TOOL_NAME,
  GENERATE_MEDIA_TOOL_NAME,
  USER_TERMINAL_READ_TOOL_NAME,
  ASK_ADVISOR_TOOL_NAME,
  CONVENE_COUNCIL_TOOL_NAME,
  MARK_CHAPTER_TOOL_NAME,
  SUGGEST_TASK_TOOL_NAME,
  DISMISS_SUGGESTED_TASK_TOOL_NAME,
  SUBMIT_RESULT_TOOL_NAME,
  SUBMIT_OUTPUT_TOOL_NAME,
  AST_EDIT_TOOL_NAME,
} from "@orvlet/contracts";
import type { ToolEntry } from "../types.js";
import { createReadToolEntry } from "./read.js";
import { MOTION_TOOL_NAMES } from "./motion.js";
import { createBashToolEntry } from "./bash.js";
import { createJsToolEntry } from "./node-repl.js";
import { createComputerUseToolEntries } from "./computer-use.js";
import { createAppControlToolEntries } from "./app-control.js";
import { createLspToolEntries } from "./lsp.js";
import { createStructuralToolEntries } from "./ast-grep.js";
import { createTerminalToolEntries } from "./terminal.js";
import { createDebugToolEntry } from "./debug.js";
import { createMobileDeviceToolEntries } from "./mobile-device.js";
import { createPhoneControlToolEntry } from "./phone-control.js";
import { createRemoteExecToolEntry } from "./remote-exec.js";
import { createRemoteRunCodeToolEntry } from "./remote-run-code.js";
import { createSandboxEnvToolEntry } from "./sandbox-env.js";
import { createAccountReadToolEntry, createAccountWriteToolEntry } from "./account-connectors.js";
import { withLspPostEditDiagnostics } from "./lsp-post-edit.js";
import { withAutoFormatAfterEdit } from "./auto-format-post-edit.js";
import { withSecurityGuidanceAfterEdit } from "./security-guidance-post-edit.js";
import { APPLY_PATCH_TOOL_NAME } from "./apply-patch.js";
import { createGrepToolEntry } from "./grep.js";
import { createAgentToolEntry, createTaskToolEntry } from "./agent.js";
import { isSubagentDispatchToolName } from "../compat.js";
import { createEnterPlanModeToolEntry } from "./plan-mode.js";
import { createSubmitResultToolEntry } from "./submit-result.js";
import { createToolRuleNameSet } from "../tool-visibility.js";
import type { RegisterBuiltInToolsOptions } from "./registration-options.js";
import { builtInTools } from "./built-in-tool-entries.js";

// ============================================================
// Built-in Tool Handlers
// ============================================================

// import { workflowToolEntry } from "./workflow.js";

// direct The branch is retained Glob/Grep The tools are implemented; embedded search Branch by registerBuiltInTools
// Unified hiding Glob/Grep, and passed Bash find/grep Take the search.

/**
 * The 10 tools that are not registered when the dynamic workflow is disabled.
 * The word "green" means "no way to start a workflow", so create, repair, save and the fast-foot experiment — four
 * run-facing tools — are taken down; read-only run introspection tools are also listed, as they are disabled only for history the user can no longer operate.
 * `ListModels` is also listed: its only purpose is to let a run pick `subagent_model`, and if it is left out while filling CreateWorkflow it only points the model at tools that do not exist.
 * The old `Workflow` tools (the `/expert` script channel) are another feature, **not in** this list.
 */
const DYNAMIC_WORKFLOW_TOOL_NAMES: ReadonlySet<string> = new Set([
  CREATE_WORKFLOW_TOOL_NAME,
  AMEND_WORKFLOW_TOOL_NAME,
  SAVE_WORKFLOW_TOOL_NAME,
  LIST_SAVED_WORKFLOWS_TOOL_NAME,
  LIST_MODELS_TOOL_NAME,
  EVAL_WORKFLOW_SNIPPET_TOOL_NAME,
  LIST_WORKFLOW_RUNS_TOOL_NAME,
  GET_WORKFLOW_RUN_TOOL_NAME,
  RESUME_WORKFLOW_RUN_TOOL_NAME,
  RESOLVE_WORKFLOW_QUESTION_TOOL_NAME,
]);

export function registerBuiltInTools(
  registry: {
    register(entry: ToolEntry, options?: { silentDuplicateWarning?: boolean }): void;
  },
  options: RegisterBuiltInToolsOptions = {},
): void {
  const allowedTools = options.allowedTools ? new Set(options.allowedTools) : undefined;
  const disallowedTools = createToolRuleNameSet(options.disallowedTools);

  for (const entry of builtInTools) {
    if (entry.metadata.name === "edit_files_batch" &&
        (!allowedTools?.has("edit_files_batch") || disallowedTools?.has("Edit") || disallowedTools?.has("ApplyPatch"))) continue;
    if (
      options.embeddedSearchEnabled === true &&
      (entry.metadata.name === "Glob" || entry.metadata.name === "Grep")
    ) {
      continue;
    }
    if (allowedTools && !allowedTools.has(entry.metadata.name)) {
      continue;
    }
    if (disallowedTools?.has(entry.metadata.name)) {
      continue;
    }
    if (isSubagentDispatchToolName(entry.metadata.name) && options.includeAgent !== true) {
      continue;
    }
    // ListAgents lists the agents Agent starts and TeamDispatch starts them, so both are offered
    // wherever Agent is (never to a subagent).
    if (
      (entry.metadata.name === "ListAgents" || entry.metadata.name === "TeamDispatch" || entry.metadata.name === "CsvFanout" || entry.metadata.name === "TeamElect") &&
      options.includeAgent !== true
    ) {
      continue;
    }
    if (entry.metadata.name === "Skill" && options.includeSkill === false) {
      continue;
    }
    if (entry.metadata.name === "SendMessage" && options.includeSendMessage !== true) {
      continue;
    }
    if (
      entry.metadata.name === "RespondToCoordinator" &&
      options.includeRespondToCoordinator !== true
    ) {
      continue;
    }
    if (entry.metadata.name === "submit_result" && options.includeSubmitResult !== true) continue;
    if (entry.metadata.name === SUBMIT_OUTPUT_TOOL_NAME && options.includeSubmitOutput !== true) continue;
    if (entry.metadata.name === "escalate" && options.includeEscalate !== true) {
      continue;
    }
    if (entry.metadata.name === "Workflow" && options.includeWorkflow !== true) {
      continue;
    }
    if (
      (entry.metadata.name === "CronCreate" ||
        entry.metadata.name === "CronList" ||
        entry.metadata.name === "CronUpdate" ||
        entry.metadata.name === "CronDelete") &&
      options.includeAutomation !== true
    ) {
      continue;
    }
    if (entry.metadata.name === SEARCH_SESSIONS_TOOL_NAME && options.includeSessionSearch !== true) {
      continue;
    }
    if (entry.metadata.name === REVIEW_COMMENT_RESOLVE_TOOL_NAME && options.includeReviewCommentResolve !== true) {
      continue;
    }
    if (entry.metadata.name === KNOWLEDGE_SEARCH_TOOL_NAME && options.includeKnowledgeSearch !== true) {
      continue;
    }
    if (entry.metadata.name === GOOGLE_WORKSPACE_EXPORT_TOOL_NAME && options.includeGoogleWorkspaceExport !== true) {
      continue;
    }
    if (GOOGLE_WORKSPACE_EDIT_TOOL_NAMES.has(entry.metadata.name) && options.includeGoogleWorkspaceEdit !== true) {
      continue;
    }
    if (MOTION_TOOL_NAMES.has(entry.metadata.name) && options.includeMotion !== true) {
      continue;
    }
    if (entry.metadata.name === CODE_MAP_TOOL_NAME && options.includeCodeMap !== true) {
      continue;
    }
    if (entry.metadata.name === ENGINE_BUILD_TOOL_NAME && options.includeEngineBuild !== true) {
      continue;
    }
    if (entry.metadata.name === GENERATE_MEDIA_TOOL_NAME && options.includeGenerateMedia !== true) {
      continue;
    }
    if (entry.metadata.name === GENERATE_IMAGE_TOOL_NAME && options.includeGenerateImage !== true) {
      continue;
    }
    if (entry.metadata.name === USER_TERMINAL_READ_TOOL_NAME && options.includeUserTerminal !== true) {
      continue;
    }
    if (entry.metadata.name === "AskUserQuestionAsync" && options.includeAsyncQuestions !== true) continue;
    if (entry.metadata.name === ANSWER_CARD_TOOL_NAME && options.includeAnswerCard !== true) continue;
    if (entry.metadata.name === CONVENE_COUNCIL_TOOL_NAME && options.includeModelCouncil !== true) continue;
    if (entry.metadata.name === ASK_ADVISOR_TOOL_NAME && options.includeAskAdvisor !== true) {
      continue;
    }
    if (entry.metadata.name === MARK_CHAPTER_TOOL_NAME && options.includeSessionChapters !== true) {
      continue;
    }
    if (
      (entry.metadata.name === SUGGEST_TASK_TOOL_NAME ||
        entry.metadata.name === DISMISS_SUGGESTED_TASK_TOOL_NAME) &&
      options.includeSuggestedTasks !== true
    ) {
      continue;
    }
    if (
      options.includeDynamicWorkflow === false &&
      DYNAMIC_WORKFLOW_TOOL_NAMES.has(entry.metadata.name)
    ) {
      continue;
    }
    if (entry.metadata.name === "ChronicleSearch" && process.platform !== "darwin") {
      continue;
    }
    if (entry.metadata.name === "RunCode" && options.includeRunCode !== true) {
      continue;
    }
    if (entry.metadata.name === "js" && options.includeNodeRepl !== true) {
      continue;
    }
    registry.register(resolveBuiltInToolEntryForBranch(entry, options), {
      silentDuplicateWarning: options.silentDuplicateWarnings,
    });
  }
  if (options.lsp) {
    for (const entry of createLspToolEntries(options.lsp)) {
      if (allowedTools && !allowedTools.has(entry.metadata.name)) continue;
      if (disallowedTools?.has(entry.metadata.name)) continue;
      registry.register(entry, { silentDuplicateWarning: options.silentDuplicateWarnings });
    }
  }
  if (options.structuralSearch) {
    for (const entry of createStructuralToolEntries(options.structuralSearch)) {
      if (allowedTools && !allowedTools.has(entry.metadata.name)) continue;
      if (disallowedTools?.has(entry.metadata.name)) continue;
      // A structural rewrite is checked like an edit (specs/live-security-guidance.md).
      const guided = entry.metadata.name === AST_EDIT_TOOL_NAME && options.formatter ? withSecurityGuidanceAfterEdit(entry, options.formatter) : entry;
      registry.register(guided, { silentDuplicateWarning: options.silentDuplicateWarnings });
    }
  }
  if (options.includeInteractiveTerminals) {
    for (const entry of createTerminalToolEntries()) {
      if (allowedTools && !allowedTools.has(entry.metadata.name)) continue;
      if (disallowedTools?.has(entry.metadata.name)) continue;
      registry.register(entry, { silentDuplicateWarning: options.silentDuplicateWarnings });
    }
  }
  if (options.debug) {
    const entry = createDebugToolEntry(options.debug);
    if ((!allowedTools || allowedTools.has(entry.metadata.name)) && !disallowedTools?.has(entry.metadata.name)) {
      registry.register(entry, { silentDuplicateWarning: options.silentDuplicateWarnings });
    }
  }
  if (options.phoneControl) {
    const entry = createPhoneControlToolEntry(options.phoneControl);
    if ((!allowedTools || allowedTools.has(entry.metadata.name)) && !disallowedTools?.has(entry.metadata.name)) {
      registry.register(entry, { silentDuplicateWarning: options.silentDuplicateWarnings });
    }
  }
  if (options.mobileDevices) {
    for (const entry of createMobileDeviceToolEntries(options.mobileDevices)) {
      if (allowedTools && !allowedTools.has(entry.metadata.name)) continue;
      if (disallowedTools?.has(entry.metadata.name)) continue;
      registry.register(entry, { silentDuplicateWarning: options.silentDuplicateWarnings });
    }
  }
  if (options.remoteExec && options.remoteExec.environments().length > 0) {
    const entry = createRemoteExecToolEntry(options.remoteExec);
    if ((!allowedTools || allowedTools.has(entry.metadata.name)) && !disallowedTools?.has(entry.metadata.name)) {
      registry.register(entry, { silentDuplicateWarning: options.silentDuplicateWarnings });
    }
  }
  // Remote code mode (specs/remote-code-mode.md): only runners the user opted in, and only where
  // RunCode itself is offered.
  if (options.remoteExec && options.includeRunCode === true && (options.remoteExec.codeModeEnvironments?.().length ?? 0) > 0) {
    const entry = createRemoteRunCodeToolEntry(options.remoteExec);
    if ((!allowedTools || allowedTools.has(entry.metadata.name)) && !disallowedTools?.has(entry.metadata.name)) {
      registry.register(entry, { silentDuplicateWarning: options.silentDuplicateWarnings });
    }
  }
  if (options.sandboxEnv && options.sandboxEnv.environments().length > 0) {
    const entry = createSandboxEnvToolEntry(options.sandboxEnv);
    if ((!allowedTools || allowedTools.has(entry.metadata.name)) && !disallowedTools?.has(entry.metadata.name)) {
      registry.register(entry, { silentDuplicateWarning: options.silentDuplicateWarnings });
    }
  }
  if (options.accountConnector && options.accountConnector.accounts().length > 0) {
    const entries = [createAccountReadToolEntry(options.accountConnector)];
    if (options.accountConnector.accounts().some((account) => account.writes.length > 0)) entries.push(createAccountWriteToolEntry(options.accountConnector));
    for (const entry of entries) {
      if (allowedTools && !allowedTools.has(entry.metadata.name)) continue;
      if (disallowedTools?.has(entry.metadata.name)) continue;
      registry.register(entry, { silentDuplicateWarning: options.silentDuplicateWarnings });
    }
  }
  if (options.includeAppControl) {
    for (const entry of createAppControlToolEntries()) {
      if (allowedTools && !allowedTools.has(entry.metadata.name)) continue;
      if (disallowedTools?.has(entry.metadata.name)) continue;
      registry.register(entry, { silentDuplicateWarning: options.silentDuplicateWarnings });
    }
  }
  if (options.computerUse) {
    for (const entry of createComputerUseToolEntries(options.computerUse)) {
      if (allowedTools && !allowedTools.has(entry.metadata.name)) continue;
      if (disallowedTools?.has(entry.metadata.name)) continue;
      registry.register(entry, { silentDuplicateWarning: options.silentDuplicateWarnings });
    }
  }
}

function resolveBuiltInToolEntryForBranch(
  entry: ToolEntry,
  options: RegisterBuiltInToolsOptions,
): ToolEntry {
  if (entry.metadata.name === "Bash") {
    return createBashToolEntry({
      bashTimeoutPolicy: options.bashTimeoutPolicy,
      embeddedSearchEnabled: options.embeddedSearchEnabled,
    });
  }
  if (entry.metadata.name === SUBMIT_RESULT_TOOL_NAME && options.submitResultSchema !== undefined) {
    return createSubmitResultToolEntry(options.submitResultSchema);
  }
  // `agent://` references read the profiles offered to this task (specs/internal-references.md).
  if (entry.metadata.name === "Read" && options.agentProfiles) {
    return createReadToolEntry({ agentProfiles: options.agentProfiles });
  }
  if (entry.metadata.name === "Grep" && options.agentProfiles) {
    return createGrepToolEntry({ agentProfiles: options.agentProfiles });
  }
  // The door is simultaneously controlled by the tool and**described**: Agent / Task The description of the workflow requests must be changed
  // CreateWorkflow", When closing the tool does not exist, remaining will only point the model to the tool that does not exist
  // options.includeDynamicWorkflow, Therefore, the first installation is necessarily consistent with the description of the branch renewed production.
  if (entry.metadata.name === "Agent") {
    return createAgentToolEntry({
      embeddedSearchEnabled: options.embeddedSearchEnabled,
      profiles: options.agentProfiles,
      ...(options.disabledBuiltInAgents ? { disabledBuiltInAgents: options.disabledBuiltInAgents } : {}),
      dynamicWorkflowEnabled: options.includeDynamicWorkflow !== false,
    });
  }
  if (entry.metadata.name === "Task") {
    return createTaskToolEntry({
      embeddedSearchEnabled: options.embeddedSearchEnabled,
      profiles: options.agentProfiles,
      ...(options.disabledBuiltInAgents ? { disabledBuiltInAgents: options.disabledBuiltInAgents } : {}),
      dynamicWorkflowEnabled: options.includeDynamicWorkflow !== false,
    });
  }
  if (entry.metadata.name === "EnterPlanMode") {
    return createEnterPlanModeToolEntry({
      embeddedSearchEnabled: options.embeddedSearchEnabled,
    });
  }
  if (entry.metadata.name === "js") {
    return createJsToolEntry({
      browserUseEnabled: options.includeBrowserUse === true,
    });
  }
  // A multi-file patch is checked file by file after it is applied (specs/live-security-guidance.md).
  if (entry.metadata.name === APPLY_PATCH_TOOL_NAME && options.formatter) {
    return withSecurityGuidanceAfterEdit(entry, options.formatter);
  }
  if (entry.metadata.name === "Edit" || entry.metadata.name === "Write" || entry.metadata.name === "HashlineEdit") {
    // Formatting runs first so the diagnostics describe the formatted file (specs/auto-format.md).
    const formatted = options.formatter ? withAutoFormatAfterEdit(entry, options.formatter) : entry;
    // Security guidance is the outermost wrapper: it describes the formatted file's added lines
    // (specs/live-security-guidance.md).
    const guided = options.formatter ? withSecurityGuidanceAfterEdit(formatted, options.formatter) : formatted;
    return options.lsp ? withLspPostEditDiagnostics(guided, options.lsp) : guided;
  }
  return entry;
}

export { builtInTools } from "./built-in-tool-entries.js";
