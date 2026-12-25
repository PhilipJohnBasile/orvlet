import { applyFileLinkRefusal, resolveFileLinkRefusal } from "./file-link-guard.js";
import { OUTBOUND_SENSITIVE_RULE_ID, outboundSensitiveRefusal } from "./outbound-sensitive-permission.js";
import { DENY_READ_RULE_ID, OUTSIDE_WRITE_BLOCKED_RULE_ID, denyReadRefusal, resolveApprovalControls } from "./approval-controls.js";
import {
  type CollaborationMode,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
  type PermissionRuleset,
  type TraceContext,
} from "@orvlet/contracts";

import type { PermissionDecisionResult, PermissionContext } from "../../permission/service.js";
import type { ExecutableToolCall, ToolEntry } from "../types.js";
import { applyMemoryFilePermission, targetsMemoryFile } from "./memory-file-permission.js";
import {
  resolveRuntimePermissionCapability,
  resolveRuntimePermissionContextWithSandbox,
} from "./permission-capability.js";
import { buildDefaultPermissionUpdates } from "./permission-suggestions.js";
import { applyCrossSessionAttachmentPermission, resolveCrossSessionAttachmentTarget } from "./cross-session-attachment-permission.js";
import {
  applyReadOnlyProfileSecretDeny,
  applySecretReadPermission,
  isSecretReadDecision,
  resolveSecretReadTargets,
  secretReadPermissionUpdates,
  uncoveredSecretPaths,
} from "./secret-file-permission.js";
import { applyPrivateStatePermission, resolvePrivateStateTargets } from "./private-state-permission.js";
import { applyRestrictedProfilePermission, resolveRestrictedProfileToolRefusal } from "./restricted-profile-permission.js";
import { resolveCaseInsensitivePaths } from "./path-case-permission.js";
import {
  applyExternalDirectoryPermission,
  externalDirectoryPermissionUpdates,
  fileToolPathShape,
  isExternalDirectoryDecision,
  uncoveredExternalDirectoriesForCall,
} from "./external-directory-permission.js";
import type { ToolExecutorDeps } from "./types.js";

interface PermissionHookInputRecheckResult {
  brokerResult?: PermissionBrokerResult;
  permissionDecision?: PermissionDecisionResult;
}

export async function recheckPermissionHookModifiedInput(input: {
  deps: ToolExecutorDeps;
  entry: ToolEntry;
  mode: CollaborationMode;
  modifiedInput: unknown;
  projectRules: PermissionRuleset | null;
  requestId: string;
  signal?: AbortSignal;
  toolCall: ExecutableToolCall;
  traceContext: TraceContext;
}): Promise<PermissionHookInputRecheckResult> {
  const runtimePermissionContext = await resolveRuntimePermissionContextWithSandbox(
    input.deps,
    input.entry,
  );
  const permissionContext: PermissionContext = {
    input: input.modifiedInput,
    mode: input.mode,
    prePlanMode: input.deps.sessionModePort?.getPrePlanMode(),
    planEnabled: input.deps.sessionModePort?.isPlanEnabled?.(),
    readOnlyProfileName: input.deps.sessionModePort?.getReadOnlyProfileName?.(),
    riskLevel: input.entry.metadata.riskLevel,
    toolName: input.toolCall.name,
    // The first judgment of the source: hook changed input After that, the draft is not confirmed to continue to be reviewed according to the same work directory.
    workingDirectory: input.deps.getWorkingDirectory(),
  };
  const rulePolicy = input.entry.resolvePermissionRulePolicy?.(
    input.modifiedInput,
    runtimePermissionContext,
  );
  if (await resolveCaseInsensitivePaths(input.deps, input.toolCall.name, input.projectRules)) {
    permissionContext.caseInsensitivePaths = true;
  }
  let decision = input.deps.permissionService.checkPermission(
    permissionContext,
    resolveRuntimePermissionCapability(input.entry, input.modifiedInput, runtimePermissionContext),
    input.projectRules,
    rulePolicy,
  );
  decision = applyMemoryFilePermission({
    decision,
    executionInput: input.modifiedInput,
    memoryRoot: input.deps.getMemoryRoot?.(),
    toolName: input.toolCall.name,
    workingDirectory: input.deps.getWorkingDirectory(),
    workspaceRoot: input.deps.getWorkspaceRoot(),
  });
  // A hook that rewrites the input to a folder outside the project asks again with it named.
  const uncoveredExternal = await uncoveredExternalDirectoriesForCall(
    input.deps,
    input.toolCall.name,
    input.modifiedInput,
    input.projectRules,
  );
  decision = applyExternalDirectoryPermission(decision, uncoveredExternal, {
    fullAccess: input.mode === "yolo" && permissionContext.planEnabled !== true,
  });
  decision = applyFileLinkRefusal(
    decision,
    await resolveFileLinkRefusal(input.deps, input.toolCall.name, input.modifiedInput),
  );
  // A rewritten input cannot move a change outside the project when the user blocks that (specs/approval-controls.md).
  if (
    uncoveredExternal.length > 0 &&
    fileToolPathShape(input.toolCall.name, input.modifiedInput)?.access === "write" &&
    (await resolveApprovalControls(input.deps)).outsideWrites === "block"
  ) {
    decision = {
      ...decision,
      decision: "deny",
      allowed: false,
      ruleId: OUTSIDE_WRITE_BLOCKED_RULE_ID,
      reason: `Changing files outside this project is blocked by the user's settings (${uncoveredExternal.slice(0, 3).join(", ")}). Work with files inside the project.`,
    };
  }
  // A hook that rewrites the input to Orvlet's private state is refused (specs/tool-approvals.md).
  decision = applyPrivateStatePermission(
    decision,
    await resolvePrivateStateTargets(input.deps, input.toolCall.name, input.modifiedInput),
  );
  // An approved call cannot be rewritten into one the restricted profile refuses (specs/restricted-profile.md).
  decision = applyRestrictedProfilePermission(
    decision,
    await resolveRestrictedProfileToolRefusal(input.toolCall.name, input.modifiedInput, String(input.deps.sessionId)),
  );
  // A hook that rewrites the input to a secret file asks again (specs/tool-approvals.md).
  const secretTargets = await resolveSecretReadTargets(input.deps, input.toolCall.name, input.modifiedInput);
  // A read-only profile never reads them (specs/dots.md).
  decision = applyReadOnlyProfileSecretDeny(decision, secretTargets, permissionContext.readOnlyProfileName);
  const uncoveredSecrets = uncoveredSecretPaths(secretTargets, input.projectRules);
  decision = applySecretReadPermission(decision, uncoveredSecrets);
  decision = applyCrossSessionAttachmentPermission(
    decision,
    resolveCrossSessionAttachmentTarget(input.toolCall.name, input.modifiedInput, String(input.deps.sessionId)),
  );
  // A hook that rewrites the input to a path a deny-read rule covers is refused (specs/approval-controls.md).
  const denyRead = await denyReadRefusal(
    input.deps,
    await resolveApprovalControls(input.deps),
    input.toolCall.name,
    input.modifiedInput,
  );
  if (denyRead) decision = { ...decision, decision: "deny", allowed: false, ruleId: DENY_READ_RULE_ID, reason: denyRead };
  // A hook that rewrites a message or form so it carries a card number, ID or unrequested health or
  // finance detail is refused too (specs/outbound-sensitive-guard.md).
  const outbound = outboundSensitiveRefusal(String(input.deps.sessionId), input.toolCall.name, input.modifiedInput);
  if (outbound) decision = { ...decision, decision: "deny", allowed: false, ruleId: OUTBOUND_SENSITIVE_RULE_ID, reason: outbound };
  const secretRead = isSecretReadDecision(decision);
  const externalAsk = isExternalDirectoryDecision(decision);

  if (decision.decision === "deny") {
    return {
      brokerResult: { decision: "deny", reason: decision.reason },
      permissionDecision: decision,
    };
  }
  if (
    decision.decision !== "ask" ||
    (decision.ruleId !== "rule.project.ask" &&
      !secretRead &&
      !externalAsk &&
      !targetsMemoryFile({
        executionInput: input.modifiedInput,
        memoryRoot: input.deps.getMemoryRoot?.(),
        toolName: input.toolCall.name,
        workingDirectory: input.deps.getWorkingDirectory(),
        workspaceRoot: input.deps.getWorkspaceRoot(),
      }))
  ) {
    return {};
  }

  const suggestedPermissionUpdates = secretRead
    ? secretReadPermissionUpdates(uncoveredSecrets)
    : externalAsk
      ? externalDirectoryPermissionUpdates(uncoveredExternal)
      : (rulePolicy?.suggestedPermissionUpdates ??
        buildDefaultPermissionUpdates(input.toolCall.name, input.modifiedInput));
  const brokerResult = await input.deps.permissionBroker.requestPermission(
    {
      input: input.modifiedInput,
      mode: input.mode,
      reason: decision.reason ?? `Tool ${input.toolCall.name} requires approval`,
      requestId: input.requestId,
      requestedAt: new Date(),
      riskLevel: decision.riskLevel,
      ruleId: decision.ruleId,
      sessionId: input.deps.sessionId,
      sideEffectScope: decision.sideEffectScope,
      suggestedPermissionUpdates,
      ...(secretRead
        ? { optionsPolicy: "secret-read" as const }
        : externalAsk
          ? { optionsPolicy: "external-directory" as const }
          : {}),
      toolCallId: input.toolCall.id as PermissionBrokerRequest["toolCallId"],
      toolName: input.toolCall.name,
      traceId: input.traceContext.traceId,
      turnId: input.traceContext.turnId ?? input.deps.turnId,
    },
    {
      signal: input.signal,
      timeoutMs: input.deps.permissionTimeoutMs,
    },
  );
  return { brokerResult, permissionDecision: decision };
}
