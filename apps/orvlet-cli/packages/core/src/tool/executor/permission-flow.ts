/* eslint-disable max-lines -- the permission flow keeps its ordered gates in one function; per-site approval helpers live in browser-site-permission.ts. */
import { applyFileLinkRefusal, resolveFileLinkRefusal } from "./file-link-guard.js";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  AMEND_WORKFLOW_TOOL_NAME,
  APPROVAL_NOTE_MAX_CHARS,
  CREATE_WORKFLOW_TOOL_NAME,
  CoreErrorType,
  createCoreError,
  isCoreError,
  traceContextToLogContext,
  type CollaborationMode,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
  type PermissionRuleset,
  type TraceContext,
  type ToolExecutionSpanWriter,
} from "@orvlet/contracts";
import type { HookRunResult } from "../../hooks/index.js";
import type { PermissionContext } from "../../permission/service.js";
import { COMPUTER_USE_DISPATCH_APPROVAL_MINUTES, isComputerUseToolName } from "@orvlet/shared";
import { isTakeoverGatedTool } from "@orvlet/shared/takeover-audit";
import * as browserSite from "./browser-site-permission.js";
import type { ExecutableToolCall, ToolEntry, ToolExecutionResult } from "../types.js";
import { resolveWorkspacePath } from "../path-policy.js";
import { normalizeToolExecutionInput } from "../input-normalization.js";
import { resolveToolApproval } from "./approval-gate.js";
import { applyShellPolicyGate } from "./shell-policy-gate.js";
import { protectedReviewerFileReason } from "./protected-reviewer-files.js";

type ResolvedApproval = {
  gate: "ask" | "proceed";
  display?: ReturnType<typeof resolveToolApproval>["display"];
  optionsPolicy?: ReturnType<typeof resolveToolApproval>["optionsPolicy"];
};
import { createErrorResult, createPermissionErrorResult } from "./errors.js";
import { emitPermissionDenied, emitPermissionRequested, emitPermissionResolved } from "./events.js";
import {
  isOrdinaryApprovalPrompt,
  recordUserDenial,
  retryApprovalAnswersPrompt,
} from "./denied-action-permission.js";
import { DENIED_ACTION_RETRY_APPROVAL_REASON } from "../../permission/denied-action-retry.js";
import { PROJECT_ASK_REASON_PREFIX } from "../../permission/rule-reasons.js";
import {
  applyPreToolPermissionDecision,
  runPermissionDeniedHooks,
  runPermissionPromptNotificationHooks,
  runPermissionRequestHooks,
} from "./hook-flow.js";
import { applyEditedApprovalScope } from "./approval-scope-answer.js";
import { racePermissionResponders } from "./permission-responder-race.js";
import {
  loadProjectPermissionRuleset,
  persistProjectPermissionUpdates,
} from "./permission-rules-persistence.js";
import {
  resolveRuntimePermissionCapability,
  resolveRuntimePermissionContextWithSandbox,
} from "./permission-capability.js";
import { buildDefaultPermissionUpdates } from "./permission-suggestions.js";
import {
  APPROVAL_DIGEST_MISMATCH_REASON,
  APPROVAL_DIGEST_MISMATCH_RULE_ID,
  approvedActionStillMatches,
  snapshotApprovedAction,
} from "./approval-digest.js";
import { recheckPermissionHookModifiedInput } from "./permission-input-recheck.js";
import type { ToolExecutorDeps } from "./types.js";
import { summarizeInput } from "./utils.js";
import { validateInput } from "./validation.js";
import { applyMemoryFilePermission } from "./memory-file-permission.js";
import { applyCrossSessionAttachmentPermission, resolveCrossSessionAttachmentTarget } from "./cross-session-attachment-permission.js";
import {
  applySecretReadPermission,
  isSecretReadDecision,
  resolveSecretReadTargets,
  secretReadPermissionUpdates,
  applyReadOnlyProfileSecretDeny,
  uncoveredSecretPaths,
} from "./secret-file-permission.js";
import { applyPrivateStatePermission, resolvePrivateStateTargets } from "./private-state-permission.js";
import { applyRestrictedProfilePermission, resolveRestrictedProfileToolRefusal } from "./restricted-profile-permission.js";
import { resolveCaseInsensitivePaths } from "./path-case-permission.js";
import {
  applyLiveArtifactPermission,
  getLiveArtifactToolCall,
} from "../live-artifacts/live-artifact-tool-calls.js";
import { applyPluginChangePermission, isPluginChangeCall } from "./plugin-change-permission.js";
import { OUTBOUND_SECRET_RULE_ID, outboundSecretFinding, outboundSecretReason } from "../../permission/outbound-secret.js";
import { OUTBOUND_SENSITIVE_RULE_ID, outboundSensitiveRefusal } from "./outbound-sensitive-permission.js";
import { recordUrlProvenanceApproval, urlProvenanceAskReason } from "./url-provenance-permission.js";
import { SEEN_URL_POLICY_RULE_ID, seenUrlPolicyDecision } from "./seen-url-policy-permission.js";
import {
  UNATTENDED_CAPABILITY_LOCK_RULE_ID,
  evaluateUnattendedFullAccessSwitchGuard,
  evaluateUnattendedShellGuard,
  resolveToolTurnOrigin,
} from "./unattended-capability-guard.js";
import type { TurnOrigin } from "@orvlet/shared/dec2026-audit-hardening";
import {
  applyToolDefinitionChange,
  dropServerChangedToolRules,
  pinUnpinnedToolDefinitionRules,
  screenToolDefinitionRules,
  withToolDefinition,
} from "./tool-definition-permission.js";
import {
  allowedExternalDirectoriesForTask,
  applyExternalDirectoryPermission,
  externalDirectoryPermissionUpdates,
  isExternalDirectoryDecision,
  resolveExternalDirectoryTargets,
  taskExternalDirectoryGrants,
  uncoveredExternalDirectories,
} from "./external-directory-permission.js";
import {
  APPROVAL_AUTO_REJECT_RULE_ID,
  DENY_READ_RULE_ID,
  OUTSIDE_READ_BLOCKED_RULE_ID,
  OUTSIDE_WRITE_BLOCKED_RULE_ID,
  approvalPromptKinds,
  autoRejectReason,
  autoRejectedKind,
  denyReadRefusal,
  permanentDeletionReason,
  elevatedTerminalInputReason,
  protectedConfigFileReason,
  resolveApprovalControls,
} from "./approval-controls.js";
import type { ExternalDirectoryAccessGrant } from "../types.js";

type ToolPermissionFlowResult =
  | {
      allowed: true;
      executionInput: unknown;
      permissionWaitMs?: number;
      /** Rule that allowed the call without a prompt, when there was no prompt. */
      permissionRuleId?: string;
      /**
       * The user chose Full access for the workflow actors of the run this call starts, in a
       * confirmation that offered it (specs/dynamic-workflows.md, "Permission mode").
       */
      workflowActorsFullAccess?: true;
      /** The note the user typed with the approval; shown to the model with the tool result. */
      approvalNote?: string;
      /** Folders outside the workspace this call may use (specs/tool-approvals.md). */
      externalDirectoryAccess?: ExternalDirectoryAccessGrant;
    }
  | { allowed: false; result: ToolExecutionResult };

/** The user's note of an allow answer, bounded; anything else yields none. */
export function approvalNoteOf(result: { decision: string; approvalNote?: string }): string | undefined {
  if (result.decision !== "allow" && result.decision !== "modify") return undefined;
  const note = result.approvalNote?.trim();
  return note ? note.slice(0, APPROVAL_NOTE_MAX_CHARS) : undefined;
}

export async function resolveToolPermission(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  entry: ToolEntry,
  executionInput: unknown,
  preToolHookResult: HookRunResult,
  mode: CollaborationMode,
  traceContext: TraceContext,
  signal?: AbortSignal,
  telemetry?: ToolExecutionSpanWriter,
  /** The tool-call review could not see this input as written: the user decides. */
  reviewAskReason?: string,
  offeredToolNames?: ReadonlySet<string>,
  turnContext?: {
    automationTurn?: boolean;
    turnOrigin?: TurnOrigin;
  },
): Promise<ToolPermissionFlowResult> {
  // A live artifact's call is never evaluated under Full access: project deny rules must apply to
  // it, and the result asks unless the per-artifact rule allows it (specs/live-artifacts.md).
  const liveArtifactCall = getLiveArtifactToolCall(toolCall.id);
  const permissionContext: PermissionContext = {
    toolName: toolCall.name,
    input: executionInput,
    riskLevel: entry.metadata.riskLevel,
    mode: liveArtifactCall && mode === "yolo" ? "build" : mode,
    prePlanMode: deps.sessionModePort?.getPrePlanMode(),
    planEnabled: deps.sessionModePort?.isPlanEnabled?.(),
    readOnlyProfileName: deps.sessionModePort?.getReadOnlyProfileName?.(),
    // workflow The draft is free of confirmation to analyze the relative route according to the work directory, see PermissionService of
    // isPreapprovedWorkflowDraftWrite.
    workingDirectory: deps.getWorkingDirectory(),
    ...browserSite.browserTabOriginContext(deps, toolCall.name),
    ...(await browserSite.browserAlwaysAllowedContext(toolCall.name)),
    ...(await browserSite.browserProjectFilesContext(deps, toolCall.name, executionInput)),
  };
  const runtimePermissionContext = await resolveRuntimePermissionContextWithSandbox(deps, entry);
  const rulePolicy = entry.resolvePermissionRulePolicy?.(executionInput, runtimePermissionContext);
  let suggestedPermissionUpdates =
    rulePolicy?.suggestedPermissionUpdates ??
    buildDefaultPermissionUpdates(toolCall.name, executionInput);

  let projectRules: PermissionRuleset | null;
  try {
    projectRules = await loadProjectPermissionRuleset(deps);
  } catch (error) {
    return {
      allowed: false,
      result: createErrorResult(
        toolCall,
        createCoreError(CoreErrorType.StorageError, "Failed to load project permission rules", {
          cause: error instanceof Error ? error : undefined,
          context: { sessionId: deps.sessionId, toolCallId: toolCall.id, toolName: toolCall.name },
          recoverable: true,
        }),
      ),
    };
  }

  // On a case-insensitive volume, deny and ask rules of file tools also match `A.TXT` for `a.txt`.
  if (await resolveCaseInsensitivePaths(deps, toolCall.name, projectRules)) {
    permissionContext.caseInsensitivePaths = true;
  }
  const permissionCapability = resolveRuntimePermissionCapability(entry, executionInput, runtimePermissionContext);
  // An MCP tool's "always allow" rules only cover the definition they were made for.
  const definition = entry.approvalDefinition;
  const definitionScreen = definition
    ? screenToolDefinitionRules(projectRules, toolCall.name, definition)
    : undefined;
  const unscreenedRules = projectRules;
  if (definition && definitionScreen) {
    projectRules = definitionScreen.rules;
    suggestedPermissionUpdates = withToolDefinition(suggestedPermissionUpdates, toolCall.name, definition);
  }
  let permissionDecision = deps.permissionService.checkPermission(
    permissionContext,
    permissionCapability,
    projectRules,
    rulePolicy,
  );
  if (definition && definitionScreen?.serverChanged.length) {
    // The server behind the tool runs another command or URL: its "always allow" rules are dropped now.
    await dropServerChangedToolRules(deps, definitionScreen.serverChanged, toolCall, traceContext);
  }
  if (definition && (definitionScreen?.stale.length || definitionScreen?.serverChanged.length)) {
    permissionDecision = applyToolDefinitionChange({
      decision: permissionDecision,
      definition,
      stale: definitionScreen.stale,
      serverChanged: definitionScreen.serverChanged,
      // Whether one of the stale rules would have allowed this call as the tool was.
      staleRuleWouldAllow:
        permissionDecision.decision === "ask" &&
        deps.permissionService.checkPermission(permissionContext, permissionCapability, unscreenedRules, rulePolicy)
          .ruleId === "rule.project.allow",
    });
  }
  if (definition && definitionScreen && permissionDecision.ruleId === "rule.project.allow") {
    await pinUnpinnedToolDefinitionRules(deps, definitionScreen.unpinned, definition, toolCall, traceContext);
  }
  permissionDecision = applyPreToolPermissionDecision(permissionDecision, preToolHookResult, mode);
  permissionDecision = applyMemoryFilePermission({
    decision: permissionDecision,
    executionInput,
    memoryRoot: deps.getMemoryRoot?.(),
    toolName: toolCall.name,
    workingDirectory: deps.getWorkingDirectory(),
    workspaceRoot: deps.getWorkspaceRoot(),
  });
  // Paths outside the project ask with the folder named, unless allowed or in Full access
  // (specs/tool-approvals.md, "Files outside the project").
  const fullAccess = mode === "yolo" && permissionContext.planEnabled !== true && !liveArtifactCall;
  // The user's approval controls (specs/approval-controls.md), from the task's effective policy.
  const approvalControls = await resolveApprovalControls(deps);
  const externalTargets = await resolveExternalDirectoryTargets(deps, toolCall.name, executionInput);
  const uncoveredExternal = uncoveredExternalDirectories(
    externalTargets,
    projectRules,
    taskExternalDirectoryGrants(deps),
  );
  const outsideRead = externalTargets?.access === "read";
  permissionDecision = applyExternalDirectoryPermission(permissionDecision, uncoveredExternal, {
    // "Always ask" makes reads outside the project ask in Full access too.
    fullAccess: fullAccess && !(outsideRead && approvalControls.outsideReads === "always-ask"),
  });
  // A link out of the workspace and protected write locations are refused in every mode
  // (specs/file-tools-symlink-guard.md).
  permissionDecision = applyFileLinkRefusal(
    permissionDecision,
    await resolveFileLinkRefusal(deps, toolCall.name, executionInput),
  );
  // "Block" refuses reads outside the project in every mode (specs/approval-controls.md).
  if (outsideRead && uncoveredExternal.length > 0 && approvalControls.outsideReads === "block") {
    permissionDecision = {
      ...permissionDecision,
      decision: "deny",
      allowed: false,
      ruleId: OUTSIDE_READ_BLOCKED_RULE_ID,
      reason: `Reading files outside this project is blocked by the user's settings (${uncoveredExternal.slice(0, 3).join(", ")}). Work with files inside the project.`,
    };
  }
  // "Block" refuses file changes outside the project in every mode (specs/approval-controls.md).
  if (externalTargets?.access === "write" && uncoveredExternal.length > 0 && approvalControls.outsideWrites === "block") {
    permissionDecision = {
      ...permissionDecision,
      decision: "deny",
      allowed: false,
      ruleId: OUTSIDE_WRITE_BLOCKED_RULE_ID,
      reason: `Changing files outside this project is blocked by the user's settings (${uncoveredExternal.slice(0, 3).join(", ")}). Work with files inside the project.`,
    };
  }
  // Deny-read rules refuse the path whatever allowed the call (specs/command-sandbox.md, "Deny-read rules").
  const denyRead = await denyReadRefusal(deps, approvalControls, toolCall.name, executionInput);
  if (denyRead) {
    permissionDecision = { ...permissionDecision, decision: "deny", allowed: false, ruleId: DENY_READ_RULE_ID, reason: denyRead };
  }
  // A message or form the agent sends for the user never carries a card number or government ID,
  // nor a health or finance detail the user did not ask to send (specs/outbound-sensitive-guard.md).
  const outbound =
    permissionDecision.decision === "deny" ? undefined : outboundSensitiveRefusal(String(deps.sessionId), toolCall.name, executionInput);
  if (outbound) {
    permissionDecision = { ...permissionDecision, decision: "deny", allowed: false, ruleId: OUTBOUND_SENSITIVE_RULE_ID, reason: outbound };
  }
  // Orvlet's private state is refused outright, whatever allowed the call (specs/tool-approvals.md,
  // "Orvlet's private state"); a deny stays a deny through every later step.
  permissionDecision = applyPrivateStatePermission(
    permissionDecision,
    await resolvePrivateStateTargets(deps, toolCall.name, executionInput),
  );
  // Tools the restricted profile turns off are refused whatever allowed the call
  // (specs/restricted-profile.md).
  permissionDecision = applyRestrictedProfilePermission(
    permissionDecision,
    await resolveRestrictedProfileToolRefusal(toolCall.name, executionInput, String(deps.sessionId)),
  );
  // Files that may contain secrets ask last, whatever allowed the call (specs/tool-approvals.md).
  const secretTargets = await resolveSecretReadTargets(deps, toolCall.name, executionInput);
  // A read-only profile never reads them, even with an allow rule (specs/dots.md).
  permissionDecision = applyReadOnlyProfileSecretDeny(
    permissionDecision,
    secretTargets,
    permissionContext.readOnlyProfileName,
  );
  const uncoveredSecrets = uncoveredSecretPaths(secretTargets, projectRules);
  permissionDecision = applySecretReadPermission(permissionDecision, uncoveredSecrets);
  // Another task's attachment is read only with the user's permission, each time (specs/internal-references.md).
  permissionDecision = applyCrossSessionAttachmentPermission(
    permissionDecision,
    resolveCrossSessionAttachmentTarget(toolCall.name, executionInput, String(deps.sessionId)),
  );
  const secretRead = isSecretReadDecision(permissionDecision);
  if (secretRead) suggestedPermissionUpdates = secretReadPermissionUpdates(uncoveredSecrets);
  // A live artifact's call asks whatever the mode or rules said, unless its per-artifact rule
  // allows it; its prompt can never save a project or session rule (specs/live-artifacts.md).
  if (liveArtifactCall) {
    permissionDecision = applyLiveArtifactPermission(permissionDecision, liveArtifactCall, {
      keepAsk: secretRead || isExternalDirectoryDecision(permissionDecision),
    });
    if (!secretRead) suggestedPermissionUpdates = [];
  }
  // Plugin changes ask last too, with Allow once and Deny only (specs/plugin-manager-tool.md).
  const pluginChange =
    !secretRead &&
    permissionDecision.decision !== "deny" &&
    isPluginChangeCall(toolCall.name, executionInput);
  permissionDecision = applyPluginChangePermission(permissionDecision, pluginChange);
  if (pluginChange) suggestedPermissionUpdates = [];
  const externalAsk = !pluginChange && isExternalDirectoryDecision(permissionDecision);
  if (!secretRead && externalAsk && !liveArtifactCall) {
    suggestedPermissionUpdates = externalDirectoryPermissionUpdates(uncoveredExternal);
  }
  // The folders this call may use outside the workspace (handlers re-check containment with them).
  const externalDirectoryAccess = {
    unrestricted: fullAccess,
    directories: allowedExternalDirectoriesForTask(deps, projectRules),
  };

  deps.logger?.debug("Tool permission evaluated", {
    ...traceContextToLogContext(traceContext),
    decision: permissionDecision.decision,
    event: "tool.permission.evaluated",
    inputSummary: summarizeInput(toolCall.input),
    mode,
    module: "core.tool.executor",
    reason: permissionDecision.reason,
    riskLevel: permissionDecision.riskLevel,
    ruleId: permissionDecision.ruleId,
    sideEffectScope: permissionDecision.sideEffectScope,
    status:
      permissionDecision.decision === "allow"
        ? "completed"
        : permissionDecision.decision === "ask"
          ? "waiting"
          : "failed",
    toolCallId: toolCall.id,
    toolName: toolCall.name,
  });

  // A shell command about to run without a prompt is checked against the user's shell policy
  // first; the policy can only block it or hand it to the user (specs/approval-reviewer.md).
  let shellPolicyAskReason: string | undefined;
  // The agent cannot switch its policy off: naming the reviewer's files always asks, in every mode.
  // Protected files that can make commands run ask even in Edit automatically, and permanent
  // deletions ask in every mode except Turbo unless the user lets the mode decide
  // (specs/approval-controls.md). Like the reviewer files, no hook, rule or reviewer answers them.
  const protectedReason =
    (await protectedReviewerFileReason(toolCall.name, executionInput, deps.getWorkingDirectory())) ??
    reviewAskReason ??
    (fullAccess || mode === "turbo"
      ? undefined
      : await protectedConfigFileReason(deps, toolCall.name, executionInput)) ??
    (approvalControls.deletions === "ask" && mode !== "turbo"
      ? permanentDeletionReason(toolCall.name, executionInput)
      : undefined) ??
    (mode === "turbo" ? undefined : elevatedTerminalInputReason(String(deps.sessionId), toolCall.name, executionInput));
  if (protectedReason && permissionDecision.decision !== "deny") {
    shellPolicyAskReason = protectedReason;
    permissionDecision = { ...permissionDecision, allowed: false, decision: "ask", reason: protectedReason };
  }
  // A web address or search payload the model built without provenance asks in every mode, with
  // Allow once and Deny only (specs/url-provenance-admission.md); a deny stays a deny.
  const outboundSecret =
    protectedReason === undefined && permissionDecision.decision !== "deny"
      ? outboundSecretFinding(toolCall.name, executionInput)
      : undefined;
  const provenanceReason = outboundSecret
    ? outboundSecretReason(outboundSecret)
    : protectedReason === undefined && permissionDecision.decision !== "deny"
      ? urlProvenanceAskReason(String(deps.sessionId), toolCall.name, executionInput, permissionContext.browserSiteAlwaysAllowed)
      : undefined;
  if (provenanceReason) {
    shellPolicyAskReason = provenanceReason;
    permissionDecision = {
      ...permissionDecision,
      allowed: false,
      decision: "ask",
      reason: provenanceReason,
      ...(outboundSecret ? { ruleId: OUTBOUND_SECRET_RULE_ID, alwaysAsk: true } : {}),
    };
  }
  // Fetch only seen URLs (specs/web-domain-policy.md): an address not seen in the task is refused
  // before any request in an unattended run, and is an Allow once in an interactive task.
  if (protectedReason === undefined && permissionDecision.decision !== "deny") {
    const seenUrl = await seenUrlPolicyDecision({
      sessionId: String(deps.sessionId),
      toolInput: executionInput,
      toolName: toolCall.name,
      unattended: deps.permissionBroker.unattended === true,
      workspaceRoot: deps.getWorkspaceRoot(),
    });
    if (seenUrl?.kind === "refuse") {
      return shellPolicyBlocked(deps, toolCall, seenUrl.reason, mode, traceContext, telemetry, SEEN_URL_POLICY_RULE_ID);
    }
    if (seenUrl?.kind === "ask") {
      shellPolicyAskReason = seenUrl.reason;
      permissionDecision = { ...permissionDecision, allowed: false, decision: "ask", reason: seenUrl.reason };
    }
    const effectiveOrigin = resolveToolTurnOrigin({
      automationTurn: turnContext?.automationTurn,
      turnOrigin: turnContext?.turnOrigin,
      runtimeScope: deps.runtimeScope,
      brokerUnattended: deps.permissionBroker.unattended === true,
    });
    const unattendedGuard =
      evaluateUnattendedShellGuard({ toolInput: executionInput, toolName: toolCall.name, origin: effectiveOrigin }) ??
      evaluateUnattendedFullAccessSwitchGuard({ toolInput: executionInput, toolName: toolCall.name, origin: effectiveOrigin });
    if (unattendedGuard?.kind === "refuse") {
      return shellPolicyBlocked(
        deps,
        toolCall,
        unattendedGuard.reason,
        mode,
        traceContext,
        telemetry,
        UNATTENDED_CAPABILITY_LOCK_RULE_ID,
      );
    }
  }
  if (permissionDecision.allowed) {
    const policy = await applyShellPolicyGate(deps, toolCall, executionInput, traceContext, signal);
    if (policy.kind === "block") {
      return shellPolicyBlocked(deps, toolCall, policy.reason, mode, traceContext, telemetry);
    }
    if (policy.kind === "ask") {
      shellPolicyAskReason = policy.reason;
      permissionDecision = {
        ...permissionDecision,
        allowed: false,
        decision: "ask",
        reason: policy.reason,
      };
    } else {
      browserSite.updateMarker(deps, toolCall.name, browserSite.grantedOrigin(permissionDecision));
      telemetry?.setPermissionDecision("not_required");
      return withGenerateImageInputReadPermissions({
        allowed: true,
        executionInput,
        permissionRuleId: permissionDecision.ruleId,
        externalDirectoryAccess,
      }, deps, toolCall, mode, traceContext, signal, telemetry, offeredToolNames);
    }
  }

  if (permissionDecision.decision === "deny") {
    telemetry?.setPermissionDecision("denied");
    await emitPermissionDenied(deps, toolCall, permissionDecision.reason, traceContext);

    deps.logger?.warn("Tool permission denied", {
      ...traceContextToLogContext(traceContext),
      decision: permissionDecision.decision,
      event: "tool.permission.denied",
      mode,
      module: "core.tool.executor",
      reason: permissionDecision.reason,
      ruleId: permissionDecision.ruleId,
      status: "failed",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
    });
    return {
      allowed: false,
      result: createPermissionErrorResult(toolCall, permissionDecision.reason, {
        decision: permissionDecision.decision,
        mode,
        ruleId: permissionDecision.ruleId,
      }),
    };
  }

  // The secret-file ask has its own options and no tool preview may skip it. The outside-the-project
  // ask keeps the tool's preview (for example an edit's diff) but always asks with its own options.
  const toolApproval = secretRead || pluginChange
    ? undefined
    : resolveToolApproval(deps, toolCall, entry, executionInput, traceContext);
  let approval: ResolvedApproval = shellPolicyAskReason !== undefined
    ? {
        gate: "ask" as const,
        ...(toolApproval?.display ? { display: toolApproval.display } : {}),
        optionsPolicy: "no-always-allow" as const,
      }
    : secretRead
    ? { gate: "ask" as const, optionsPolicy: "secret-read" as const }
    : pluginChange
      ? { gate: "ask" as const, optionsPolicy: "plugin-change" as const }
      : externalAsk
        ? {
            gate: "ask" as const,
            ...(toolApproval?.display ? { display: toolApproval.display } : {}),
            optionsPolicy: liveArtifactCall ? ("no-always-allow" as const) : ("external-directory" as const),
          }
        : liveArtifactCall
          ? {
              gate: "ask" as const,
              ...(toolApproval?.display ? { display: toolApproval.display } : {}),
              optionsPolicy: "no-always-allow" as const,
            }
          : toolApproval!;
  // A session started from a paired phone does not keep Computer Use app approvals for good: the
  // prompt offers 30 minutes instead of "Always allow in this project" (row 1936).
  if (deps.startedFromDispatch === true && approval.gate === "ask" && approval.optionsPolicy === undefined && isComputerUseToolName(toolCall.name)) {
    approval = { ...approval, optionsPolicy: "timed-session-allow" };
    // The only rule an approval may time-limit is the app of this call (computed here, not by the client).
  }
  // Approving an ask that named outside folders lets this call use them.
  const approvedExternalAccess = {
    ...externalDirectoryAccess,
    directories: [
      ...new Set([
        ...externalDirectoryAccess.directories,
        ...(externalAsk || secretRead ? uncoveredExternal : []),
      ]),
    ],
  };
  if (approval.gate === "proceed") {
    const policy = await applyShellPolicyGate(deps, toolCall, executionInput, traceContext, signal);
    if (policy.kind === "block") {
      return shellPolicyBlocked(deps, toolCall, policy.reason, mode, traceContext, telemetry);
    }
    if (policy.kind === "run") {
      browserSite.updateMarker(deps, toolCall.name, undefined);
      telemetry?.setPermissionDecision("not_required");
      return withGenerateImageInputReadPermissions(
        { allowed: true, executionInput, externalDirectoryAccess },
        deps,
        toolCall,
        mode,
        traceContext,
        signal,
        telemetry,
        offeredToolNames,
      );
    }
    shellPolicyAskReason = policy.reason;
    permissionDecision = { ...permissionDecision, reason: policy.reason };
    approval = { gate: "ask", optionsPolicy: "no-always-allow" };
  }
  // A prompt caused by the shell policy never offers a rule to save.
  if (shellPolicyAskReason !== undefined) suggestedPermissionUpdates = [];

  // One fresh retry of a user-denied action (specs/denied-action-retry.md): the user's one-use retry
  // approval answers exactly one ordinary prompt of exactly the recorded action. Every deny was
  // decided above; a special prompt (secret file, outside folder, plugin change, live artifact, shell
  // policy, an always-ask tool) is still shown to the user.
  const ordinaryPrompt = isOrdinaryApprovalPrompt({
    optionsPolicy: approval.optionsPolicy,
    alwaysAsk: permissionDecision.alwaysAsk,
    special: secretRead || pluginChange || externalAsk || Boolean(liveArtifactCall) || shellPolicyAskReason !== undefined,
  });
  if (retryApprovalAnswersPrompt(deps, toolCall, executionInput, ordinaryPrompt)) {
    await emitPermissionResolved(
      deps,
      toolCall,
      `perm_${crypto.randomUUID()}`,
      { decision: "allow", reason: DENIED_ACTION_RETRY_APPROVAL_REASON, resolvedAt: new Date() },
      traceContext,
    );
    deps.logger?.info("Tool permission answered by the user's retry approval", {
      ...traceContextToLogContext(traceContext),
      event: "tool.permission.retry_approval",
      mode,
      module: "core.tool.executor",
      status: "completed",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
    });
    telemetry?.setPermissionDecision("granted");
    return withGenerateImageInputReadPermissions(
      { allowed: true, executionInput, externalDirectoryAccess },
      deps,
      toolCall,
      mode,
      traceContext,
      signal,
      telemetry,
      offeredToolNames,
    );
  }

  // Prompt kinds the user declines automatically (specs/approval-controls.md): no prompt, the model
  // gets the reason. Approvals stay on for every other kind.
  const rejectedKind = autoRejectedKind(
    approvalControls,
    approvalPromptKinds({
      toolName: toolCall.name,
      ruleId: permissionDecision.ruleId,
      ...(externalAsk && externalTargets ? { externalAccess: externalTargets.access } : {}),
      ...(approval.optionsPolicy ? { optionsPolicy: approval.optionsPolicy } : {}),
    }),
  );
  if (rejectedKind) {
    const reason = autoRejectReason(rejectedKind, permissionDecision.reason);
    telemetry?.setPermissionDecision("denied");
    await emitPermissionDenied(deps, toolCall, reason, traceContext);
    deps.logger?.info("Tool permission declined automatically", {
      ...traceContextToLogContext(traceContext),
      event: "tool.permission.auto_rejected",
      kind: rejectedKind,
      mode,
      module: "core.tool.executor",
      status: "failed",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
    });
    return {
      allowed: false,
      result: createPermissionErrorResult(toolCall, reason, {
        decision: "deny",
        mode,
        ruleId: APPROVAL_AUTO_REJECT_RULE_ID,
      }),
    };
  }

  const browserSiteOrigin = deps.permissionService.browserSiteOptionOrigin(permissionContext);
  const workflowActorsFullAccessOffered = offersWorkflowActorsFullAccess({
    mode,
    planEnabled: permissionContext.planEnabled === true,
    runtimeScope: deps.runtimeScope,
    secretRead: secretRead || pluginChange,
    toolName: toolCall.name,
  });
  const requestId = `perm_${crypto.randomUUID()}`;
  const askedAction = snapshotApprovedAction({ requestId, toolName: toolCall.name, input: executionInput });
  // Pre-emit takeover gate (specs/takeover-audit.md): while the user holds control the Host answers
  // this only after handback, so the ask never becomes a pending or visible interaction for the
  // agent's step. A timeout refuses the step instead of running it.
  if (isTakeoverGatedTool(toolCall.name) && deps.permissionBroker.takeoverGate) {
    const gate = await deps.permissionBroker.takeoverGate({
      sessionId: deps.sessionId,
      requestId,
      toolName: toolCall.name,
    });
    if (!gate.proceed) {
      const reason = gate.reason ?? "You have control; the step was not offered.";
      telemetry?.setPermissionDecision("denied");
      await emitPermissionDenied(deps, toolCall, reason, traceContext);
      return {
        allowed: false,
        result: createPermissionErrorResult(toolCall, reason, {
          decision: "deny",
          mode,
          requestId,
          ruleId: "takeover.held",
        }),
      };
    }
  }
  telemetry?.markPermissionRequested();
  await emitPermissionRequested(
    deps,
    toolCall,
    executionInput,
    requestId,
    permissionDecision.riskLevel,
    permissionDecision.reason,
    suggestedPermissionUpdates,
    traceContext,
    {
      ...approval,
      ...(browserSiteOrigin ? { browserSiteOrigin } : {}),
      ...(workflowActorsFullAccessOffered ? { workflowActorsFullAccessOffered } : {}),
    },
  );
  // The prompt is now visible; Notification hooks must not delay it or the responder race.
  void runPermissionPromptNotificationHooks(deps, toolCall, mode, traceContext, offeredToolNames);

  let brokerResult: PermissionBrokerResult;
  // Only the user's own answer through the broker can choose Full access for workflow actors.
  let answeredByBroker = false;
  let normalizedHookModifiedInput: unknown;
  let useNormalizedHookModifiedInput = false;
  const permissionWaitStartedAt = Date.now();
  try {
    // There was once a series `await runPermissionRequestHooks(...)`,
    // broker to wait hook The chain returns before it starts. Synchronization PermissionRequest hook (During the time of blocking,
    // Confirm that the window is rendered (on top) emitPermissionRequested), But answered deferred Not registered, the user
    // Every click is made resolveInteraction the silence of the word is abandoned — confirm the permanent death window.
    // The Rules: hook The Chain and broker The first decision comes into force, the loser is in force abort And not to be waiting.
    const raceOutcome = await racePermissionResponders({
      onHookFailure: (error) => {
        // hook Chain failure only leads it back: Assistant respondent infrastructure failure should not make a refusal decision on the user
        // Confirm the window to wait broker Reply to.
        deps.logger?.warn("PermissionRequest hook chain failed; waiting for client decision", {
          ...traceContextToLogContext(traceContext),
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "tool.permission.hook_race_forfeited",
          module: "core.tool.executor",
          requestId,
          status: "waiting",
          toolCallId: toolCall.id,
          toolName: toolCall.name,
        });
      },
      requestBroker: (brokerSignal, claimResponse) =>
        deps.permissionBroker.requestPermission(
          {
            input: executionInput,
            mode,
            reason: permissionDecision.reason ?? `Tool ${toolCall.name} requires approval`,
            requestId,
            actionDigest: askedAction.digest,
            requestedAt: new Date(),
            riskLevel: permissionDecision.riskLevel,
            ruleId: permissionDecision.ruleId,
            sessionId: deps.sessionId,
            sideEffectScope: permissionDecision.sideEffectScope,
            suggestedPermissionUpdates,
            ...(approval.optionsPolicy ? { optionsPolicy: approval.optionsPolicy } : {}),
            ...(browserSiteOrigin ? { browserSiteOrigin } : {}),
            ...(workflowActorsFullAccessOffered ? { workflowActorsFullAccessOffered } : {}),
            toolCallId: toolCall.id as PermissionBrokerRequest["toolCallId"],
            toolName: toolCall.name,
            traceId: traceContext.traceId,
            turnId: traceContext.turnId ?? deps.turnId,
          },
          {
            signal: brokerSignal,
            claimResponse,
            timeoutMs: deps.permissionTimeoutMs,
          },
        ),
      // A PermissionRequest hook never answers a plugin change or a live artifact's call; only the
      // user does (specs/plugin-manager-tool.md, specs/live-artifacts.md). Nor a prompt the shell
      // policy caused (specs/approval-reviewer.md, "Shell policy").
      runHooks: async (hookSignal) =>
        pluginChange || liveArtifactCall || shellPolicyAskReason !== undefined
          ? undefined
          : runPermissionRequestHooks(
          deps,
          toolCall,
          executionInput,
          requestId,
          permissionDecision,
          mode,
          traceContext,
          hookSignal,
          offeredToolNames,
        ),
      ...(signal === undefined ? {} : { signal }),
    });
    brokerResult = raceOutcome.result;
    answeredByBroker = raceOutcome.source === "broker";
    const permissionHookResult = raceOutcome.source === "hook" ? raceOutcome.result : undefined;

    if (permissionHookResult?.decision === "modify") {
      normalizedHookModifiedInput = normalizeToolExecutionInput({
        entry,
        input: permissionHookResult.modifiedInput ?? executionInput,
        logger: deps.logger,
        source: "permission",
      });
      useNormalizedHookModifiedInput = true;
      if (!validateInput(normalizedHookModifiedInput, entry)) {
        // PermissionRequest hook You can rewrite the target route, and the post-modified input cannot follow the permission results before the modification.
        const recheck = await recheckPermissionHookModifiedInput({
          deps,
          entry,
          mode,
          modifiedInput: normalizedHookModifiedInput,
          projectRules,
          requestId,
          signal,
          toolCall,
          traceContext,
        });
        if (recheck.permissionDecision) permissionDecision = recheck.permissionDecision;
        if (recheck.brokerResult) {
          brokerResult = recheck.brokerResult;
          useNormalizedHookModifiedInput = brokerResult.decision === "allow";
        }
      }
    }
  } catch (error) {
    telemetry?.setPermissionDecision("denied");
    const coreError = isCoreError(error)
      ? error
      : createCoreError(CoreErrorType.PermissionDenied, "Permission request failed", {
          cause: error instanceof Error ? error : undefined,
          context: { requestId, toolCallId: toolCall.id, toolName: toolCall.name },
          recoverable: true,
        });
    await emitPermissionResolved(
      deps,
      toolCall,
      requestId,
      {
        decision: "deny",
        reason: coreError.message,
        resolvedAt: new Date(),
      },
      traceContext,
    );
    return { allowed: false, result: createErrorResult(toolCall, coreError) };
  }

  const resolvedPermission = {
    ...applyEditedApprovalScope(brokerResult, {
      toolName: toolCall.name,
      input: executionInput,
      workingDirectory: deps.getWorkingDirectory(),
      riskLevel: permissionDecision.riskLevel,
      ...(approval.optionsPolicy ? { optionsPolicy: approval.optionsPolicy } : {}),
    }),
    resolvedAt: brokerResult.resolvedAt ?? new Date(),
  };
  const permissionWaitMs = Math.max(0, Math.round(Date.now() - permissionWaitStartedAt));
  // The user's explicit Deny may be retried once (specs/denied-action-retry.md).
  const userDenial = recordUserDenial(deps, toolCall, executionInput, resolvedPermission, answeredByBroker);
  await emitPermissionResolved(deps, toolCall, requestId, resolvedPermission, traceContext, userDenial);

  deps.logger?.info("Tool permission resolved", {
    ...traceContextToLogContext(traceContext),
    decision: resolvedPermission.decision,
    event: "tool.permission.resolved",
    mode,
    module: "core.tool.executor",
    reason: resolvedPermission.reason,
    requestId,
    status:
      resolvedPermission.decision === "allow" || resolvedPermission.decision === "modify"
        ? "completed"
        : "failed",
    toolCallId: toolCall.id,
    toolName: toolCall.name,
  });

  if (resolvedPermission.decision === "deny") {
    telemetry?.setPermissionDecision("denied");
    // PermissionDenied hooks (specs/hooks.md, "Runtime events"): the reviewer refused the call.
    if (resolvedPermission.reviewerDenial) {
      void runPermissionDeniedHooks(deps, toolCall, executionInput, resolvedPermission.reason, mode, traceContext);
    }
    // The justification of the Ask rule that caused this prompt reaches the model with the user's
    // answer too (specs/approval-controls.md, "Rule justifications").
    const ruleJustification =
      permissionDecision.ruleId === "rule.project.ask" &&
      resolvedPermission.reasonSource === undefined &&
      resolvedPermission.preserveReasonFormatting !== true &&
      permissionDecision.reason?.startsWith(PROJECT_ASK_REASON_PREFIX)
        ? permissionDecision.reason
        : undefined;
    return {
      allowed: false,
      result: createPermissionErrorResult(
        toolCall,
        ruleJustification ? `${resolvedPermission.reason ?? "Denied"} (${ruleJustification})` : resolvedPermission.reason,
        {
          decision: resolvedPermission.decision,
          mode,
          reasonSource: resolvedPermission.reasonSource,
          requestId,
          ruleId: permissionDecision.ruleId,
        },
        resolvedPermission.preserveReasonFormatting
          ? { preserveReasonFormatting: true }
          : undefined,
      ),
    };
  }

  if (resolvedPermission.decision === "escalate") {
    telemetry?.setPermissionDecision("denied");
    return {
      allowed: false,
      result: createErrorResult(
        toolCall,
        createCoreError(
          CoreErrorType.PermissionEscalation,
          resolvedPermission.reason ?? `Permission escalation requested for ${toolCall.name}`,
          {
            context: {
              decision: resolvedPermission.decision,
              mode,
              requestId,
              ruleId: permissionDecision.ruleId,
              toolName: toolCall.name,
            },
            recoverable: true,
          },
        ),
      ),
    };
  }

  if (
    resolvedPermission.decision === "allow" &&
    !useNormalizedHookModifiedInput &&
    !approvedActionStillMatches(
      askedAction,
      { requestId, toolName: toolCall.name, input: executionInput },
      resolvedPermission.actionDigest,
    )
  ) {
    telemetry?.setPermissionDecision("denied");
    await emitPermissionDenied(deps, toolCall, APPROVAL_DIGEST_MISMATCH_REASON, traceContext);
    return {
      allowed: false,
      result: createPermissionErrorResult(toolCall, APPROVAL_DIGEST_MISMATCH_REASON, {
        decision: "deny",
        mode,
        requestId,
        ruleId: APPROVAL_DIGEST_MISMATCH_RULE_ID,
      }),
    };
  }

  if (resolvedPermission.permissionUpdates?.length) {
    try {
      await persistProjectPermissionUpdates(
        deps,
        resolvedPermission.permissionUpdates,
        traceContext,
      );
    } catch (error) {
      return {
        allowed: false,
        result: createErrorResult(
          toolCall,
          createCoreError(
            CoreErrorType.StorageError,
            "Failed to persist project permission update",
            {
              cause: error instanceof Error ? error : undefined,
              context: {
                requestId,
                sessionId: deps.sessionId,
                toolCallId: toolCall.id,
                toolName: toolCall.name,
              },
              recoverable: true,
            },
          ),
        ),
      };
    }
  }

  if (resolvedPermission.sessionPermissionUpdates?.length) {
    // Session Not Confirmed: Only Session in Memory ruleset,
    // The sustainability of the project level above is unseen.
    if (approval.optionsPolicy === "timed-session-allow") {
      // Exactly the app rule this core computed, for 30 minutes, whatever the answer carried.
      deps.permissionService.grantTimedSessionPermission(suggestedPermissionUpdates, COMPUTER_USE_DISPATCH_APPROVAL_MINUTES * 60_000);
    } else {
      deps.permissionService.grantSessionPermission(resolvedPermission.sessionPermissionUpdates);
    }
    deps.logger?.info("Session permission granted", {
      ...traceContextToLogContext(traceContext),
      event: "tool.permission.session_grant.applied",
      module: "core.tool.executor",
      requestId,
      status: "completed",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      updateCount: resolvedPermission.sessionPermissionUpdates.length,
    });
  }

  if (provenanceReason && resolvedPermission.decision === "allow") {
    recordUrlProvenanceApproval(String(deps.sessionId), toolCall.name, executionInput);
  }
  const siteGrant = { offered: browserSiteOrigin, requestId, traceContext };
  await browserSite.applyGrant(deps, toolCall, resolvedPermission, siteGrant);
  telemetry?.setPermissionDecision("granted");
  if (resolvedPermission.decision !== "modify") {
    const workflowActorsFullAccess =
      workflowActorsFullAccessOffered &&
      answeredByBroker &&
      resolvedPermission.decision === "allow" &&
      resolvedPermission.workflowActorsFullAccess === true &&
      !useNormalizedHookModifiedInput;
    if (workflowActorsFullAccess) {
      deps.logger?.info("Workflow actors may act without asking for this run", {
        ...traceContextToLogContext(traceContext),
        event: "tool.permission.workflow_actors_full_access",
        module: "core.tool.executor",
        requestId,
        status: "completed",
        toolCallId: toolCall.id,
        toolName: toolCall.name,
      });
    }
    return withGenerateImageInputReadPermissions({
      allowed: true,
      executionInput: useNormalizedHookModifiedInput ? normalizedHookModifiedInput : executionInput,
      permissionWaitMs,
      // A hook-rewritten input was checked again with its own paths; keep only the task's folders.
      externalDirectoryAccess: useNormalizedHookModifiedInput
        ? externalDirectoryAccess
        : approvedExternalAccess,
      ...(workflowActorsFullAccess ? { workflowActorsFullAccess: true as const } : {}),
      ...(approvalNoteOf(resolvedPermission) ? { approvalNote: approvalNoteOf(resolvedPermission) as string } : {}),
    }, deps, toolCall, mode, traceContext, signal, telemetry, offeredToolNames);
  }

  const modifiedInput = useNormalizedHookModifiedInput
    ? normalizedHookModifiedInput
    : normalizeToolExecutionInput({
        entry,
        input: resolvedPermission.modifiedInput ?? executionInput,
        logger: deps.logger,
        source: "permission",
      });
  const modifiedInputValidation = validateInput(modifiedInput, entry);
  if (modifiedInputValidation) {
    return {
      allowed: false,
      result: createErrorResult(toolCall, modifiedInputValidation),
    };
  }
  // An input the answer edited (an SDK host's permission callback, specs/sdk-embedding.md) is
  // checked again like a hook's: deny rules, private state, deny-read rules and outside folders
  // apply to the edited input, and a new ask goes to the same responder with that input.
  if (!useNormalizedHookModifiedInput && resolvedPermission.modifiedInput !== undefined) {
    const recheck = await recheckPermissionHookModifiedInput({
      deps,
      entry,
      mode,
      modifiedInput,
      projectRules,
      requestId: `perm_${crypto.randomUUID()}`,
      signal,
      toolCall,
      traceContext,
    });
    if (recheck.permissionDecision?.decision === "deny" || (recheck.brokerResult && recheck.brokerResult.decision !== "allow")) {
      const reason = recheck.permissionDecision?.reason ?? recheck.brokerResult?.reason ?? "The edited input was not allowed.";
      await emitPermissionDenied(deps, toolCall, reason, traceContext);
      return {
        allowed: false,
        result: createPermissionErrorResult(toolCall, reason, {
          decision: "deny",
          mode,
          ruleId: recheck.permissionDecision?.ruleId ?? permissionDecision.ruleId,
        }),
      };
    }
  }
  return withGenerateImageInputReadPermissions(
    {
      allowed: true,
      executionInput: modifiedInput,
      permissionWaitMs,
      externalDirectoryAccess,
      ...(approvalNoteOf(resolvedPermission) ? { approvalNote: approvalNoteOf(resolvedPermission) as string } : {}),
    },
    deps,
    toolCall,
    mode,
    traceContext,
    signal,
    telemetry,
    offeredToolNames,
  );
}

/** Input files a tool reads in its handler, by tool (specs/orvlet-engine-images.md, specs/media-creation-jobs.md). */
const TOOL_INPUT_READ_FIELDS: Readonly<Record<string, readonly string[]>> = {
  GenerateImage: ["source_path", "mask_path", "control_path"],
  GenerateMedia: ["reference_path"],
};

/**
 * GenerateImage reads source and mask PNGs, and GenerateMedia a reference image, as part of the
 * handler. Admit each read through the ordinary Read permission flow after the tool's own
 * decision, so neither decision silently grants the other (specs/orvlet-engine-images.md).
 */
async function withGenerateImageInputReadPermissions(
  result: Extract<ToolPermissionFlowResult, { allowed: true }>,
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  mode: CollaborationMode,
  traceContext: TraceContext,
  signal?: AbortSignal,
  telemetry?: ToolExecutionSpanWriter,
  offeredToolNames?: ReadonlySet<string>,
): Promise<ToolPermissionFlowResult> {
  const fields = TOOL_INPUT_READ_FIELDS[toolCall.name];
  if (!fields) return result;
  const tool = toolCall.name;
  const input = result.executionInput;
  if (typeof input !== "object" || input === null || Array.isArray(input)) return result;
  const paths = input as Record<string, unknown>;
  const requested = fields.flatMap((field) => {
    const path = paths[field];
    return typeof path === "string" ? [{ field, path }] : [];
  });
  if (requested.length === 0) return result;

  const fileSystem = deps.fileSystemPort;
  if (!fileSystem) {
    telemetry?.setPermissionDecision("denied");
    return {
      allowed: false,
      result: createPermissionErrorResult(
        toolCall,
        `${tool} cannot verify its input paths without the workspace file-system service.`,
        { decision: "deny", mode, source: `${tool}.Read` },
      ),
    };
  }
  const workspaceRoot = resolve(deps.getWorkspaceRoot());
  let workspaceRootReal: string;
  try {
    const rootStat = await fileSystem.stat({ path: workspaceRoot }, signal === undefined ? undefined : { signal });
    if (rootStat.kind !== "directory" || !rootStat.realPath) throw new Error("workspace real path is unavailable");
    workspaceRootReal = resolve(rootStat.realPath);
  } catch {
    telemetry?.setPermissionDecision("denied");
    return {
      allowed: false,
      result: createPermissionErrorResult(
        toolCall,
        `${tool} cannot verify the workspace's real path before reading its inputs.`,
        { decision: "deny", mode, source: `${tool}.Read` },
      ),
    };
  }

  const readEntry = deps.registry.get("Read");
  if (!readEntry) {
    telemetry?.setPermissionDecision("denied");
    return {
      allowed: false,
      result: createPermissionErrorResult(
        toolCall,
        `${tool} cannot read its input files because the Read tool is unavailable.`,
        { decision: "deny", mode, source: `${tool}.Read` },
      ),
    };
  }

  let readWaitMs = 0;
  const checkedPaths = new Set<string>();
  const admittedPaths = new Map<string, string>();
  for (const target of requested) {
    let absolutePath: string;
    try {
      absolutePath = resolveWorkspacePath({
        inputPath: target.path,
        operation: "read",
        workingDirectory: deps.getWorkingDirectory(),
        workspaceRoot: deps.getWorkspaceRoot(),
      });
    } catch (error) {
      telemetry?.setPermissionDecision("denied");
      return {
        allowed: false,
        result: createErrorResult(
          toolCall,
          error instanceof Error ? error : new Error(`Invalid ${target.field} path`),
        ),
      };
    }
    if (!isPathInside(workspaceRoot, absolutePath)) {
      telemetry?.setPermissionDecision("denied");
      return {
        allowed: false,
        result: createPermissionErrorResult(
          toolCall,
          `${target.field} must resolve inside the active workspace.`,
          { decision: "deny", mode, source: `${tool}.Read` },
        ),
      };
    }

    let realPath: string;
    try {
      const inputStat = await fileSystem.stat({ path: absolutePath }, signal === undefined ? undefined : { signal });
      if (inputStat.kind !== "file" || !inputStat.realPath) throw new Error("input real path is unavailable");
      realPath = resolve(inputStat.realPath);
    } catch {
      telemetry?.setPermissionDecision("denied");
      return {
        allowed: false,
        result: createPermissionErrorResult(
          toolCall,
          `${tool} could not verify ${target.field} before reading it.`,
          { decision: "deny", mode, source: `${tool}.Read` },
        ),
      };
    }
    if (!isPathInside(workspaceRootReal, realPath)) {
      telemetry?.setPermissionDecision("denied");
      return {
        allowed: false,
        result: createPermissionErrorResult(
          toolCall,
          `${target.field} must resolve inside the active workspace; symbolic links to outside files are refused.`,
          { decision: "deny", mode, source: `${tool}.Read` },
        ),
      };
    }

    for (const pathToAdmit of absolutePath === realPath ? [absolutePath] : [absolutePath, realPath]) {
      if (checkedPaths.has(pathToAdmit)) continue;
      checkedPaths.add(pathToAdmit);
      const readInput = { file_path: pathToAdmit };
      const readCall: ExecutableToolCall = {
        id: `read_${crypto.randomUUID()}`,
        name: "Read",
        input: readInput,
      };
      const readPermission = await resolveToolPermission(
        deps,
        readCall,
        readEntry,
        readInput,
        { additionalContexts: [] },
        mode,
        traceContext,
        signal,
        undefined,
        undefined,
        offeredToolNames,
      );
      if (!readPermission.allowed) {
        telemetry?.setPermissionDecision("denied");
        const message = readPermission.result.error?.message ?? `Read permission was denied for ${target.field}.`;
        return {
          allowed: false,
          result: createPermissionErrorResult(
            toolCall,
            `${tool} could not read ${target.field}: ${message}`,
            { decision: "deny", mode, source: `${tool}.Read` },
          ),
        };
      }

      const admittedInput = readPermission.executionInput as { file_path?: unknown };
      if (admittedInput.file_path !== pathToAdmit) {
        telemetry?.setPermissionDecision("denied");
        return {
          allowed: false,
          result: createPermissionErrorResult(
            toolCall,
            `${tool}'s Read approval changed ${target.field}; retry with the approved path as an explicit ${tool} input.`,
            { decision: "deny", mode, source: `${tool}.Read` },
          ),
        };
      }
      readWaitMs += readPermission.permissionWaitMs ?? 0;
    }
    admittedPaths.set(target.field, realPath);
  }

  const permissionWaitMs = (result.permissionWaitMs ?? 0) + readWaitMs;
  return {
    ...result,
    executionInput: { ...(input as Record<string, unknown>), ...Object.fromEntries(admittedPaths) },
    ...(permissionWaitMs > 0 ? { permissionWaitMs } : {}),
  };
}

function isPathInside(root: string, target: string): boolean {
  const inside = relative(root, target);
  return inside !== "" && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

/**
 * A CreateWorkflow/AmendWorkflow confirmation may offer Full access for the run's workflow actors
 * only while the asking task itself is in Full access, outside plan mode, as a main session
 * (specs/dynamic-workflows.md, "Permission mode"). Exported for tests.
 */
export function offersWorkflowActorsFullAccess(input: {
  mode: CollaborationMode;
  planEnabled: boolean;
  runtimeScope?: string;
  secretRead: boolean;
  toolName: string;
}): boolean {
  return (
    (input.toolName === CREATE_WORKFLOW_TOOL_NAME || input.toolName === AMEND_WORKFLOW_TOOL_NAME) &&
    input.mode === "yolo" &&
    !input.planEnabled &&
    !input.secretRead &&
    input.runtimeScope !== "subagent"
  );
}

async function shellPolicyBlocked(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  reason: string,
  mode: CollaborationMode,
  traceContext: TraceContext,
  telemetry?: ToolExecutionSpanWriter,
  ruleId = "shell_policy.blocked",
): Promise<ToolPermissionFlowResult> {
  telemetry?.setPermissionDecision("denied");
  await emitPermissionDenied(deps, toolCall, reason, traceContext);
  return {
    allowed: false,
    result: createPermissionErrorResult(toolCall, reason, {
      decision: "deny",
      mode,
      ruleId,
    }),
  };
}
