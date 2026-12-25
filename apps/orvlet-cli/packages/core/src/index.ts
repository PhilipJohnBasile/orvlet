// ============================================================
// Core package exports
// ============================================================

// Agent components
export * from "./agent/index.js";

// Context Builder
export * from "./context/index.js";

// Compact helpers
export * from "./compact/index.js";

// Memory paths
export { resolveProjectMemoryRoot } from "./memory/project-root.js";
// Settings → Memory review and revisions, run by the management agent (specs/memory-review-corrections.md).
export {
  MEMORY_FOLDER_ID_PATTERN,
  reviewProjectMemoryFolder,
  reviseProjectMemoryFolder,
  markMemorySourcesDeleted,
  type MemoryRevisionAction,
} from "./memory/review-facade.js";
export type { MemoryReview, MemoryReviewEntry, MemoryReviewReplaced } from "./memory/review.js";
// Memory snapshots: sealed export, offline verification and provenance-downgrading import (specs/memory-snapshots.md).
export { FileMemoryStore } from "./memory/store.js";
export {
  MEMORY_SNAPSHOT_FORMAT,
  exportMemorySnapshot,
  importMemorySnapshot,
  serializeMemorySnapshot,
  verifyMemorySnapshot,
  type MemorySnapshot,
  type MemorySnapshotImportResult,
  type MemorySnapshotVerification,
} from "./memory/snapshot.js";
// Task lifecycle facts for the local task event archive (specs/local-task-event-archive.md).
export {
  setProcessTaskLifecycleSink,
  type TaskLifecycleFact,
  type TaskLifecycleOutcome,
  type TaskLifecycleSink,
} from "./runtime/methods/task-lifecycle-recording.js";

// Tool components
export { ToolScheduler, defaultToolScheduler, READ_ONLY_TOOLS } from "./tool/scheduler.js";
export type { ToolSchedule, ToolScheduleItem, ToolDependency } from "./tool/scheduler.js";
export { createToolRegistry, ToolRegistry, ToolRegistryImpl } from "./tool/registry.js";
// Executors are built only by the runtime's policy factory (specs/approval-reviewer.md); not exported.
export type { ToolExecutor } from "./tool/executor.js";
// JSON Schema validation used by tool contracts; `orvlet exec --output-schema` reuses it (specs/headless-cli.md).
export { validateJsonSchemaValue } from "./tool/json-schema.js";
export { estimateToolSchemaTokens } from "./tool/deferred-tools.js";
export { builtInTools, registerBuiltInTools } from "./tool/handlers/index.js";
export { endRunCodeKernelsForSession } from "./tool/handlers/run-code.js";
export {
  clearWebFetchReceiptsForTests,
  webFetchReceiptsForSessions,
  type WebFetchReceipt,
} from "./tool/handlers/webfetch-receipts.js";
// Untrusted-content marking, reused by `orvlet mcp serve` for knowledge passages (specs/mcp-server-mode.md).
export {
  neutralizeUntrustedWebText,
  UNTRUSTED_KNOWLEDGE_CONTENT_REMINDER,
  wrapUntrustedText,
} from "./tool/executor/untrusted-web-content.js";
// The dwf driver's submit profile guards should use typed declarations instead of generic declarations.
export {
  createSubmitResultToolEntry,
  submitResultToolEntry,
} from "./tool/handlers/submit-result.js";
// The workflow has been preserved store / codec: GUI The protocol processor is located in the center
// bootstrap, but the detector and the sequencer can only be one — the symptom of the writing side and reading side evolving is a "newly saved" workflow
// “It’s not out there, so it’s out there and not out there bootstrap Copy another one.
export {
  SAVED_WORKFLOW_SENTINEL,
  findSavedWorkflowShadowing,
  listSavedWorkflows,
  moveSavedWorkflow,
  parseSavedWorkflow,
  resolveSavedWorkflow,
  saveSavedWorkflow,
  savedWorkflowExists,
  savedWorkflowFileName,
  savedWorkflowPath,
  savedWorkflowRoot,
  savedWorkflowRoots,
  serializeSavedWorkflow,
  validateWorkflowArgs,
  listSavedWorkflowVersions,
  readSavedWorkflowVersion,
  restoreSavedWorkflowVersion,
  sha256OfSavedWorkflowSource,
  writeSavedWorkflowWithHistory,
  SAVED_WORKFLOW_MAX_VERSIONS,
  checkSavedWorkflowScript,
} from "./tool/handlers/saved-workflows/index.js";
export type {
  SavedWorkflowScriptCheck,
  SavedWorkflowVersionEntry,
  SavedWorkflowWriteResult,
  ResolvedSavedWorkflow,
  SavedWorkflowListResult,
  SavedWorkflowMoveResult,
  SavedWorkflowParseErrorReason,
  SavedWorkflowParseResult,
  SavedWorkflowResolveFailure,
  SavedWorkflowResolveResult,
  SavedWorkflowRoot,
  SavedWorkflowRootsOptions,
  WorkflowArgsValidation,
} from "./tool/handlers/saved-workflows/index.js";
export {
  DEFAULT_BASH_MAX_TIMEOUT_MS,
  DEFAULT_BASH_TIMEOUT_MS,
  DEFAULT_BASH_TIMEOUT_POLICY,
  resolveBashTimeoutMs,
  resolveBashTimeoutPolicy,
} from "./tool/bash-timeout-policy.js";
export type { BashTimeoutPolicy } from "./tool/bash-timeout-policy.js";
export type {
  ToolMetadata,
  ToolHandler,
  ToolExecutionContext,
  ToolEntry,
  ToolExecutionResult,
  ToolResultSerialization,
  ToolBatchResult,
  ExecutableToolCall,
  ToolBatchEvent,
} from "./tool/types.js";

// Hooks
export * from "./hooks/index.js";
// Extensions (specs/extensions.md).
export * from "./extensions/index.js";

// MCP components
export * from "./mcp/index.js";
export * from "./mcp/definition-scan.js";
export * from "./mcp/mcp-apps/app-tool-calls.js";
export type {
  McpAppToolCallInput,
  McpAppToolCallOutput,
} from "./mcp/mcp-apps/app-tool-call-runner.js";
export {
  MCP_APP_PAGE_TOOLS_MAX_TOOLS,
  MCP_APP_PAGE_TOOL_CALL_TIMEOUT_MS,
  boundMcpAppPageToolResult,
  listMcpAppPageToolsInRegistry,
  setMcpAppPageToolsInRegistry,
  validateMcpAppPageToolDescriptors,
  type McpAppPageToolCallOutput,
  type McpAppPageToolDescriptorInput,
  type McpAppPageToolInvokePort,
  type SetMcpAppPageToolsInput,
} from "./mcp/mcp-apps/page-tool-entries.js";

// Plugin Reference to the conversation (@ Plugin capability hint)
export * from "./plugin-reference/index.js";

// Node REPL/browser-use plugin runtime primitives
export { NodeReplSession } from "./repl/node-repl-session.js";
export type {
  NodeReplImage,
  NodeReplRequestMeta,
  NodeReplRunResult,
  NodeReplStructuredResult,
  NodeReplSessionOptions,
} from "./repl/node-repl-session.js";
export { setupBrowserRuntime } from "./browser-client/index.js";
export type { BrowserClientTransport } from "./browser-client/index.js";

// Subagent components
export * from "./subagent/index.js";

// Runtime task components
export * from "./runtime-task/index.js";

// Workflow components
export * from "./workflow/definition.js";
export * from "./workflow/expert.js";
export * from "./workflow/lifecycle.js";
export * from "./workflow/scheduler.js";

// Permission components
export {
  DenyPermissionBroker,
  ManualPermissionBroker,
  PermissionService,
  createDenyPermissionBroker,
  createManualPermissionBroker,
  defaultPermissionConfig,
  rememberSessionGrants,
  takeSessionGrants,
} from "./permission/index.js";
export type {
  ManualPermissionBrokerOptions,
  SessionGrantSnapshot,
  PermissionBehavior,
  PermissionContext,
  PermissionDecisionResult,
  PermissionToolCapability,
} from "./permission/index.js";
export type { PermissionConfig } from "./permission/index.js";
// Browser permissions for the agent (specs/browser-use.md, "Agent browser permissions").
export {
  browserAgentPermissionsPath,
  loadBrowserAgentPermissions,
  saveBrowserSiteAlwaysAllow,
  type LoadedBrowserAgentPermissions,
} from "./tool/browser-agent-permissions.js";
// Web domain policy files (specs/web-domain-policy.md).
export {
  globalWebDomainPolicyPath,
  loadWebDomainPolicy,
  projectWebDomainPolicyPath,
} from "./tool/web-domain-policy.js";
export {
  BROWSER_SITE_GRANT_RULE_ID,
  BrowserSiteActivity,
  NODE_REPL_JS_TOOL_NAME,
  analyzeBrowserSiteCell,
  browserSiteGrantReason,
  browserSiteHostOf,
  browserSiteLeftMessage,
  browserSiteOriginOf,
  checkBrowserCommandUnderSiteGrant,
  getBrowserSiteActivity,
  resolveBrowserSiteCandidate,
} from "./permission/index.js";
export type {
  BrowserSiteCommand,
  BrowserSiteCommandCheck,
  BrowserSiteCommandResult,
  BrowserSiteGrantMarker,
  BrowserDelegation,
} from "./permission/index.js";
// Rule reasons, the rule tester and secret files (specs/tool-approvals.md)
export {
  SECRET_READ_REASON,
  SECRET_READ_RULE_TOOL_NAME,
  permissionRuleReason,
  projectDenyReason,
  testCommandAgainstPermissionRules,
  testToolCallAgainstPermissionRules,
  proposePermissionRules,
  proposeReviewerEnvironmentNotes,
  // Rules on input fields (specs/approval-controls.md)
  inputSchemaFieldNames,
  parameterRuleProblem,
  parseParameterRuleContent,
} from "./permission/index.js";
export type { ApprovedToolCallRecord, PermissionRuleProposals } from "./permission/index.js";
export type { PermissionRuleTestResult, ToolCallRuleTestResult } from "./permission/index.js";
// Editable approval scope (specs/tool-approvals.md, "Editable approval scope")
export {
  approvalScopeSupport,
  matchApprovalScope,
  previewApprovalScope,
  suggestApprovalScopes,
  validateApprovalScope,
  webFetchRuleSubjects,
} from "./permission/index.js";
export type { ApprovalScopePreview, ApprovalScopeRequest } from "./permission/index.js";
export { scanHarnessExposure } from "./security/harness-exposure-scan.js";
export type { ExposureFinding, ExposureInput, ExposureSeverity } from "./security/harness-exposure-scan.js";
// Security gate: scan of already-read texts, severity gate and SARIF (specs/security-gate.md)
export {
  SECURITY_GATE_EXIT,
  SECURITY_GATE_SEVERITIES,
  SECURITY_REVIEW_RULE_PREFIX,
  SECURITY_SENSITIVE_FILE_RULE,
  blockingSecurityFindings,
  isSecurityGateSarif,
  isSensitiveSecurityGatePath,
  parseSecurityGateThreshold,
  scanSecurityGateFiles,
  securityGateCounts,
  securityGateSarif,
  sortSecurityFindings,
  type SecurityGateFile,
  type SecurityGateThreshold,
} from "./tool/security-scan/gate.js";
export { compareToBaseline as compareSecurityFindingsToBaseline } from "./tool/security-scan/baseline.js";
export { parseAddedLines as parseSecurityScanAddedLines } from "./tool/handlers/security-scan.js";
// Review changes (specs/change-review.md)
export type { ChangeReviewOptions, ChangeReviewRequest } from "./runtime/change-review.js";
export { ChangeReviewCostCapError } from "./runtime/change-reviewer-loop.js";
// Row #3453: the origin of a runtime's turn, for the child runtimes started from it.
export { recordTurnOriginStamp, resolveRegularTurnUnattendedOrigin, turnOriginStampFor } from "./runtime/unattended-mode-latch.js";
export type { RoomTurnOptions, RoomTurnRequest } from "./runtime/room-turn.js";
// Approval reviewer (specs/approval-reviewer.md)
export {
  APPROVAL_REVIEWER_SYSTEM_PROMPT,
  approvalReviewOutcomeState,
  buildApprovalReviewerMessages,
  classifyApprovalReviewerHardLimit,
  decideApprovalReview,
  parseApprovalReviewerVerdict,
  recentSubjectForModel,
  redactReviewerInput,
  redactReviewerString,
  runApprovalReview,
} from "./permission/index.js";
export type {
  ApprovalReviewerHardLimitResult,
  ApprovalReviewerPromptInput,
  ApprovalReviewerRecentOutcome,
  ApprovalReviewerRequestFacts,
  ApprovalReviewOutcome,
  RunApprovalReviewInput,
} from "./permission/index.js";

// Runtime
export { AgentRuntime } from "./runtime.js";
export * from "./runtime/runOutput.js";
export { createExternalTurnFaultError } from "./runtime/helpers/turn-errors.js";
export { restorableQueuedInput } from "./runtime/methods/steering-input-discard.js";
export {
  UNSTARTED_RUN_RETRY_COMMAND_TYPE,
  UNSTARTED_RUN_RETRY_PAYLOAD_KEY,
  UNSTARTED_RUN_RETRY_SOURCE_COMMAND_TYPES,
  UNSTARTED_RUN_RETRY_VERSION,
  unstartedRunRetryCandidate,
  type UnstartedRunRetryCandidate,
  type UnstartedRunRetrySnapshot,
} from "./runtime/methods/unstarted-run-retry.js";
export { compactExecutionEvidenceBySourceCommandId } from "./runtime/methods/queued-input-execution-evidence.js";
export { selectExecutionErrorMessage } from "./errors/error-payload.js";
export { repairPersistedRemoteSessionPaths } from "./runtime/helpers/persisted-remote-session-path-repair.js";
// "By value, copy a transcript to another session.” fork The second consumer is dwf of amend-resume
// Cancellation of the transfer (bootstrap of workflow-actor-transcript.ts): the same action — new Session id continue to write,
// parentID / part Export rather than let it write another, is because the symptoms of missing any replay
// (suspended parentID, The point of reference to the meeting of the father) is far from the cause.
export { cloneMessageForFork, clonePartForFork } from "./runtime/helpers/steering.js";
export type {
  ChildClientPortsContext,
  ClientFacingPorts,
} from "./runtime/helpers/child-client-ports.js";
export type {
  ActiveTurnInfo,
  AgentRuntimeConfig,
  AgentRuntimeDeps,
  AlwaysInstructionsPort,
  ConversationRewindResult,
  ExecuteTurnOptions,
  ModelExecutionContext,
  PromptAdmissionOptions,
  PromptAdmissionReceipt,
  ProviderRuntimeHeadersPort,
  ResumeSessionOptions,
  ResumeSessionResult,
  StartSavedWorkflowRunResult,
  AmendWorkflowRunSettingsInput,
  AmendWorkflowRunSettingsResult,
  TurnResult,
  TurnWorktreeTreeCapture,
  TurnWorktreeTreeChange,
  TurnWorktreeTreeHandle,
  TurnWorktreeTreePort,
  GitStepCheckpointCapture, GitStepCheckpointOptions, GitCheckpointFile,
  WorkspaceGenerateTextInput,
  WorkspaceGenerateTextResult,
  WorkspaceForkResult,
  WorkspaceCheckpointSummary,
  WorkspaceFileRewindApplyResult,
  WorkspaceFileRewindPreview,
  WorkspaceRewindRestoredFile,
  WorkspaceRewindResult,
  RuntimeFactory,
} from "./runtime.js";

// Output helpers
export { color, formatJson, supportsColor } from "./output.js";

// Environment helpers
export { getRuntimeInfo, type RuntimeInfo } from "./environment.js";

export type {
  Logger,
  LoggerFactory,
  LogContext,
  LogEntry,
  SessionEvent,
  SessionEventSink,
} from "@orvlet/contracts";
export { LogLevel, SessionEventType } from "@orvlet/contracts";
export * from "./agent-profile/main-agent-profile.js";

// Typed decisions through any configured provider (specs/typed-decisions.md).
export {
  DECISION_QUERY_SOURCE,
  expandDecisionOptions,
  formatDecisionResult,
  parseDecideCommand,
  parseDecisionReply,
  validateDecisionRequest,
  type DecisionImage,
  type DecisionOptions,
  type DecisionRequest,
  type DecisionResult,
} from "./decision/decision.js";
// User-defined content policy classification (specs/content-policy-classification.md).
export {
  CONTENT_POLICY_SCHEMA,
  NEEDS_REVIEW_LABEL,
  POLICY_DECISION_SCHEMA,
  buildPolicyDecisionRequest,
  contentPolicyDigest,
  formatPolicyDecision,
  isPolicyDecisionRecord,
  parseClassifyCommand,
  parseContentPolicy,
  policyDecisionOptions,
  policyDecisionRecord,
  validateContentPolicy,
  validatePolicyContent,
  type ContentPolicy,
  type PolicyContent,
  type PolicyDecisionRecord,
} from "./decision/content-policy.js";
export * from "./agent-profile/dot-profile.js";
export { toolStepBudgetForChild } from "./runtime/tool-step-budget.js";
export { TERMINAL_REASONS, terminalReasonOfError, terminalReasonOfEvents } from "./runtime/terminal-reason.js";
export type { TerminalReason } from "./runtime/terminal-reason.js";
export { DeferredToolError, type DeferredToolCall, type DeferredToolDecision } from "./permission/deferred-tool-calls.js";
export { McpControlError } from "./runtime/mcp-control.js";
export type { McpControlServer, McpControlTool, McpServerSource, McpToolPolicy } from "./runtime/mcp-control.js";
export type { HookRegistration } from "./hooks/types.js";
export type { AppendContextItem, AppendContextResult } from "./runtime/methods/append-context.js";
export { planForkDropGuard, summarizeSessionTurns } from "./runtime/methods/session-fork-drop-guard.js";
export { forkSourceMessagesForSession } from "./runtime/methods/session-fork-history.js";
export type { SessionTurnSummary, ForkDropGuardRefusal } from "./runtime/methods/session-fork-drop-guard.js";
export {
  isPrivateComposerMessage,
  isPrivateShellMessage,
  modelVisibleMessages,
  readModelVisibleMessages,
  withoutPrivateComposerMessages,
} from "./session-context/private-messages.js";
export * from "./finished-work-routing/index.js";
export {
  ECLOOP_ENV_VAR,
  EvidenceConditionLedger,
  GREEN_PATCH_CHECKPOINT_MAX_BYTES,
  boundUtf8Text,
  captureWorkspaceGitDiff,
  isGitCommitCommand,
  isWorkspaceTestCommand,
  resolveEvidenceConditionedExecutionConfig,
  type CapturedWorkspaceDiff,
  type EvidenceConditionLedgerOptions,
  type EvidenceConditionedExecutionConfig,
  type EvidenceConditionedExecutionOptions,
  type EvidencePostponement,
  type EvidenceTestExecution,
  type GreenPatchCheckpoint,
  type ResolvedEvidenceConditionedExecutionConfig,
  type TerminationLagWarning,
  type WorkspaceDiffCapturer,
} from "./runtime/evidence-conditioned-execution.js";
