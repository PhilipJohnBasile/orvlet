import type { PermissionRuleset } from "@orvlet/contracts";
import { COMMAND_SANDBOX_AUTO_APPROVE_RULE_ID } from "@orvlet/shared/command-sandbox";
import type { ToolPermissionRulePolicy } from "../tool/types.js";
import { NODE_REPL_JS_TOOL_NAME } from "./browser-site-cell.js";
import { resolvePlanModeTransitionPermission } from "./plan-mode-policy.js";
import { isPreapprovedWorkflowDraftWrite } from "./workflow-draft-path.js";
import { projectAskReason, projectDenyReason } from "./rule-reasons.js";
import {
  WORKFLOW_DRAFT_PREAPPROVED_RULE_ID,
  BROWSER_PROJECT_FILES_RULE_ID,
  BROWSER_SITE_GRANT_RULE_ID,
  browserSiteGrantReason,
  type PermissionContext,
  isReadOnlyProfileCapability,
  type PermissionToolCapability,
  COMMAND_SANDBOX_ESCAPE_RULE_ID,
  MCP_READ_ONLY_AUTO_APPROVE_RULE_ID,
  type PermissionDecisionResult,
  type ResolvedPermissionCapability,
  type PermissionEvaluationState,
} from "./permission-evaluation-contract.js";
import {
  matchesProjectRules,
  reportedProjectRule,
  isPreapprovedWebFetchRequest,
} from "./permission-rule-evaluation.js";
import {
  checkAlwaysAsk,
  checkPlanMode,
  checkBuildMode,
  checkEditMode,
} from "./permission-mode-evaluation.js";
import {
  resolveCapability,
  allow,
  ask,
  deny,
} from "./permission-capability-evaluation.js";

export function checkPermission(state: PermissionEvaluationState,
    context: PermissionContext,
    toolCapability?: PermissionToolCapability,
    projectRules?: PermissionRuleset | null,
    rulePolicy?: ToolPermissionRulePolicy,
  ): PermissionDecisionResult {
    const capability = resolveCapability(state, context, toolCapability);
    const planModeTransition = resolvePlanModeTransitionPermission(context);

    if (planModeTransition) {
      return planModeTransition.behavior === "allow"
        ? allow(state, context, capability, planModeTransition.ruleId, planModeTransition.reason)
        : deny(state, context, capability, planModeTransition.ruleId, planModeTransition.reason);
    }

    if (capability.requiresUserInteraction) {
      if (state.config.disallowedTools.has(context.toolName)) {
        return deny(state,
          context,
          capability,
          "rule.disallowedTools",
          `Tool ${context.toolName} is explicitly disallowed`,
        );
      }

      return ask(state,
        context,
        capability,
        "tool.userInteraction",
        `Tool ${context.toolName} requires user interaction`,
      );
    }

    // A read-only profile only narrows (specs/agent-profiles.md): no mode, rule, grant or Full access
    // lets it write. Allowed calls still go through every check below.
    // Memory writes (specs/agent-memory.md) stay out of a read-only profile, like Write/Edit to the
    // memory folder, although they are session-scoped.
    if (
      context.readOnlyProfileName &&
      (!isReadOnlyProfileCapability(capability) ||
        capability.permissionName === "memory.write" ||
        capability.permissionName === "memory.pin" ||
        capability.permissionName === "memory.untrusted" ||
        capability.permissionName === "memory.delete" ||
        capability.permissionName === "team.write")
    ) {
      return deny(state,
        context,
        capability,
        "profile.readOnly",
        `The ${context.readOnlyProfileName} profile only allows read-only tools.`,
      );
    }

    // An alwaysAsk tool must pass the approval gate; mode-based allow branches cannot bypass it.
    if (capability.alwaysAsk) {
      return checkAlwaysAsk(state, context, capability, projectRules, rulePolicy);
    }

    const planEnabled = context.planEnabled ?? context.mode === "plan";

    // Leaving an enforced command sandbox is a per-command user decision (specs/command-sandbox.md):
    // no mode (including yolo), allow rule or automatic approval skips it; hard denies and plan
    // mode still apply first.
    if (capability.commandSandboxEscape) {
      return checkCommandSandboxEscape(state,
        context,
        capability,
        planEnabled,
        projectRules,
        rulePolicy,
      );
    }
    // Turbo mode (specs/command-sandbox.md, "Turbo"): the most permissive level.
    // Unlike Full access (yolo) it also bypasses the command-sandbox escape gate and always-ask
    // tools (handled in checkCommandSandboxEscape and checkAlwaysAsk). Hard denies, the read-only
    // profile, plan mode and user-interaction tools still apply.
    if (context.mode === "turbo" && !planEnabled) {
      return allow(state, context, capability, "mode.turbo", "Turbo mode bypasses all permission prompts");
    }
    // A tool that declares fullAccessAsks is evaluated like Build mode in yolo: rules decide, then
    // it asks (specs/device-tools.md).
    if (context.mode === "yolo" && !planEnabled && !capability.fullAccessAsks) {
      return allow(state, context, capability, "mode.yolo", "Yolo mode bypasses permission prompts");
    }

    if (context.mode === "auto") {
      return deny(state,
        context,
        capability,
        "mode.auto.unimplemented",
        "Auto mode is reserved but not implemented yet",
      );
    }

    if (state.config.disallowedTools.has(context.toolName)) {
      return deny(state,
        context,
        capability,
        "rule.disallowedTools",
        `Tool ${context.toolName} is explicitly disallowed`,
      );
    }

    if (matchesProjectRules(state, projectRules, "deny", context, rulePolicy, capability.ruleKey)) {
      return deny(state,
        context,
        capability,
        "rule.project.deny",
        projectDenyReason(
          context.toolName,
          reportedProjectRule(state, projectRules, "deny", context, rulePolicy, capability.ruleKey),
        ),
      );
    }

    if (matchesProjectRules(state, projectRules, "ask", context, rulePolicy, capability.ruleKey)) {
      const specificAskRules = (projectRules?.ask ?? []).filter((rule) => Boolean(rule.ruleContent?.trim()));
      const exactAllowRules = (projectRules?.allow ?? []).filter(
        (rule) => Boolean(rule.ruleContent?.trim()) && !rule.ruleContent!.includes("*"),
      );
      const exactAllowOverridesWholeToolAsk =
        !planEnabled &&
        state.config.ignoreSavedAllowRules !== true &&
        exactAllowRules.length > 0 &&
        !matchesProjectRules(state, { ask: specificAskRules }, "ask", context, rulePolicy, capability.ruleKey) &&
        matchesProjectRules(state, { allow: exactAllowRules }, "allow", context, rulePolicy, capability.ruleKey);
      if (!exactAllowOverridesWholeToolAsk) {
        return ask(state,
          context,
          capability,
          "rule.project.ask",
          projectAskReason(
            context.toolName,
            reportedProjectRule(state, projectRules, "ask", context, rulePolicy, capability.ruleKey),
          ),
        );
      }
    }

    if (planEnabled) {
      return checkPlanMode(state, context, capability);
    }

    // A restricted run (specs/headless-cli.md, "Restricted mode") never consults saved allow rules.
    if (
      state.config.ignoreSavedAllowRules !== true &&
      matchesProjectRules(state, projectRules, "allow", context, rulePolicy, capability.ruleKey)
    ) {
      return allow(state,
        context,
        capability,
        "rule.project.allow",
        `Tool ${context.toolName} is allowed by project permission rules`,
      );
    }

    // "Always allow in this session" for an MCP tool (row 1826, specs/approval-controls.md): an
    // in-memory grant of exactly that tool, after the hard denies and project ask rules above. A
    // Computer Use app grant of a session started from a phone (row 1936) is one too, and ends
    // after 30 minutes (PermissionService.grantTimedSessionPermission).
    if (
      (context.toolName.startsWith("mcp__") || capability.ruleKey === "ComputerUse") &&
      matchesProjectRules(state, state.sessionRules, "allow", context, rulePolicy, capability.ruleKey)
    ) {
      return allow(state,
        context,
        capability,
        "rule.session.allow",
        `Tool ${context.toolName} was allowed for this session`,
      );
    }

    if (isPreapprovedWebFetchRequest(state, context)) {
      return allow(state,
        context,
        capability,
        "tool.webfetch.preapproved",
        "WebFetch URL is preapproved",
      );
    }

    // Draft-write preapproval has the same priority as WebFetch preapproval. It is
    // after plan mode, which must still block writes, including drafts, and after
    // project deny/ask rules. See workflow-draft-path.ts for the containment gate.
    if (
      isPreapprovedWorkflowDraftWrite({
        input: context.input,
        toolName: context.toolName,
        workingDirectory: context.workingDirectory,
      })
    ) {
      return allow(state,
        context,
        capability,
        WORKFLOW_DRAFT_PREAPPROVED_RULE_ID,
        "Workflow draft file is preapproved",
      );
    }

    if (state.config.allowedTools.has(context.toolName)) {
      return allow(state,
        context,
        capability,
        "rule.allowedTools",
        `Tool ${context.toolName} is explicitly allowed`,
      );
    }

    // Per-task site grant: after hard denies, project ask rules and plan mode, before the
    // high-risk ask. Only cells the analyzer proves browser-only on the granted origin qualify.
    const browserSiteOrigin = state.matchBrowserSiteGrant(context);
    if (browserSiteOrigin) {
      return {
        ...allow(state,
          context,
          capability,
          BROWSER_SITE_GRANT_RULE_ID,
          browserSiteGrantReason(browserSiteOrigin),
        ),
        browserSiteOrigin,
      };
    }

    // Files of this project opened in the built-in browser need no approval (row 1771).
    if (
      context.browserProjectFilesOnly === true &&
      context.toolName === NODE_REPL_JS_TOOL_NAME &&
      (context.mode === "build" || context.mode === "edit")
    ) {
      return allow(state,
        context,
        capability,
        BROWSER_PROJECT_FILES_RULE_ID,
        "The browser step opens only files of this project",
      );
    }

    // Explicit user switch "Run sandboxed commands without asking": after hard denies, project
    // ask rules, plan mode and explicit allows; only for commands confined by an enforced sandbox.
    if (capability.commandSandboxAutoApprove) {
      return allow(state,
        context,
        capability,
        COMMAND_SANDBOX_AUTO_APPROVE_RULE_ID,
        "Runs inside the command sandbox; automatic approval is on for this project",
      );
    }

    // The user's per-server choice "Run read-only tools without asking": after hard denies, project
    // deny and ask rules, plan mode and explicit allows; only for tools the server declares
    // read-only. Every other tool of the server keeps asking.
    if (capability.mcpReadOnlyAutoApprove && capability.readOnly && !capability.destructive) {
      return allow(state,
        context,
        capability,
        MCP_READ_ONLY_AUTO_APPROVE_RULE_ID,
        "The MCP server declares this tool read-only, and you allowed its read-only tools without asking",
      );
    }

    if (context.mode === "edit") {
      return checkEditMode(state, context, capability);
    }

    return checkBuildMode(state, context, capability);
  }

function checkCommandSandboxEscape(state: PermissionEvaluationState,
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    planEnabled: boolean,
    projectRules?: PermissionRuleset | null,
    rulePolicy?: ToolPermissionRulePolicy,
  ): PermissionDecisionResult {
    if (context.mode === "auto") {
      return deny(state,
        context,
        capability,
        "mode.auto.unimplemented",
        "Auto mode is reserved but not implemented yet",
      );
    }
    if (state.config.disallowedTools.has(context.toolName)) {
      return deny(state,
        context,
        capability,
        "rule.disallowedTools",
        `Tool ${context.toolName} is explicitly disallowed`,
      );
    }
    if (matchesProjectRules(state, projectRules, "deny", context, rulePolicy, capability.ruleKey)) {
      return deny(state,
        context,
        capability,
        "rule.project.deny",
        projectDenyReason(
          context.toolName,
          reportedProjectRule(state, projectRules, "deny", context, rulePolicy, capability.ruleKey),
        ),
      );
    }
    if (planEnabled) {
      const planDecision = checkPlanMode(state, context, capability);
      if (planDecision.decision === "deny") return planDecision;
    }
    // Turbo mode (specs/command-sandbox.md, "Turbo") allows leaving the sandbox; the
    // hard denies and plan mode above still apply.
    if (context.mode === "turbo") {
      return allow(state, context, capability, "mode.turbo", "Turbo mode allows running outside the command sandbox");
    }
    // Treated as alwaysAsk (specs/command-sandbox.md): a PreToolUse hook "allow" must not turn this
    // prompt into a silent run outside the sandbox.
    return {
      ...ask(state,
        context,
        capability,
        COMMAND_SANDBOX_ESCAPE_RULE_ID,
        "This command asks to run outside the command sandbox, where it can change files anywhere and use the network.",
      ),
      alwaysAsk: true,
    };
  }
