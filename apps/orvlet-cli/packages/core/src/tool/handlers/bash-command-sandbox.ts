// Bash tool side of the command sandbox (specs/command-sandbox.md): permission hints, the
// execution-time re-check, the enforcement request and the user/model-visible notes.

import {
  CoreErrorType,
  createCoreError,
  type ExecutionRequest,
  type ExecutionResult,
  type ExecutionSandboxEnforcement,
  type ExecutionSandboxPolicy,
} from "@orvlet/contracts";
import {
  COMMAND_SANDBOX_AUTO_APPROVE_RULE_ID,
  isCommandSandboxAutoApproveActive,
  isSandboxedCommandMode,
  type CommandSandboxState,
} from "@orvlet/shared/command-sandbox";
import {
  applyTurnSandboxGrants,
  isLeavingSandboxAllowed,
  SANDBOX_RETRY_TOOL_NAME,
} from "@orvlet/shared/command-sandbox-escalation";
import type { ToolExecutionContext } from "../types.js";
import { createBashNetworkAccess, type BashNetworkAccess } from "./bash-network-access.js";
import { detectCommandSandboxDenial, formatCommandSandboxDenialNote } from "./bash-sandbox-denial.js";

export type BashSandboxPermission = "escape" | "auto-approve" | undefined;

function wantsNoSandbox(input: unknown): boolean {
  return (
    typeof input === "object" &&
    input !== null &&
    (input as Record<string, unknown>).dangerouslyDisableSandbox === true
  );
}

/** How the sandbox affects the permission decision for one Bash input. */
export function resolveBashSandboxPermission(
  input: unknown,
  state: CommandSandboxState | undefined,
): BashSandboxPermission {
  if (!state?.enforced) return undefined;
  if (wantsNoSandbox(input)) return "escape";
  return isCommandSandboxAutoApproveActive(state) ? "auto-approve" : undefined;
}

export async function resolveCommandSandboxState(
  context: Pick<ToolExecutionContext, "executionPort" | "workspaceRoot" | "workspaceIdentity">,
): Promise<CommandSandboxState | undefined> {
  const port = context.executionPort;
  if (!port?.resolveCommandSandbox) return undefined;
  return port.resolveCommandSandbox({
    workspaceRoot: context.workspaceRoot,
    ...(context.workspaceIdentity ? { workspaceIdentity: context.workspaceIdentity } : {}),
  });
}

/**
 * The state a Bash command of this turn runs with: the resolved state plus the hosts the user
 * granted for the turn through RequestPermissions (specs/request-permissions-tool.md).
 */
export async function resolveBashSandboxState(
  context: Pick<ToolExecutionContext, "executionPort" | "workspaceRoot" | "workspaceIdentity" | "turnSandboxGrants">,
): Promise<CommandSandboxState | undefined> {
  return applyTurnSandboxGrants(await resolveCommandSandboxState(context), context.turnSandboxGrants);
}

/**
 * The administrator's requirements (specs/managed-policy.md) decide whether a command may leave an
 * enforced sandbox at all; when they do not allow Full access, the escape is refused before it asks.
 */
export function assertLeavingSandboxAllowed(
  input: { dangerouslyDisableSandbox?: boolean },
  context: Pick<ToolExecutionContext, "toolCallId">,
  state: CommandSandboxState | undefined,
): void {
  // Restricted profile (specs/restricted-profile.md): a command runs only inside an enforced
  // sandbox; where the system cannot enforce one, it is not run at all.
  if (state?.managedLimits?.restrictedProfile && !state.enforced) {
    throw createCoreError(
      CoreErrorType.PermissionDenied,
      "Blocked by the restricted profile: commands run only in the command sandbox, and this system cannot enforce it.",
      { context: { toolCallId: context.toolCallId, toolName: "Bash" }, recoverable: true },
    );
  }
  if (input.dangerouslyDisableSandbox !== true || !state?.enforced || isLeavingSandboxAllowed(state)) return;
  throw createCoreError(
    CoreErrorType.PermissionDenied,
    state.managedLimits?.restrictedProfile
      ? "Blocked by the restricted profile: commands cannot leave the command sandbox."
      : "Your administrator doesn't allow running commands outside the command sandbox on this computer.",
    { context: { toolCallId: context.toolCallId, toolName: "Bash" }, recoverable: true },
  );
}

/**
 * A call approved only because it would run in the sandbox must not run if the sandbox no longer
 * applies (the setting changed while the call was queued).
 */
export function assertSandboxStillApplies(
  input: { dangerouslyDisableSandbox?: boolean },
  context: Pick<ToolExecutionContext, "permissionRuleId" | "toolCallId">,
  state: CommandSandboxState | undefined,
): void {
  if (context.permissionRuleId !== COMMAND_SANDBOX_AUTO_APPROVE_RULE_ID) return;
  if (state?.enforced === true && input.dangerouslyDisableSandbox !== true) return;
  throw createCoreError(
    CoreErrorType.PermissionDenied,
    "The command sandbox setting changed before this command ran, so it was not run. Run the command again; you will be asked to approve it.",
    {
      context: { toolCallId: context.toolCallId, toolName: "Bash" },
      recoverable: true,
    },
  );
}

export function resolveBashSandboxEnforcement(
  input: { dangerouslyDisableSandbox?: boolean },
  context: Pick<ToolExecutionContext, "workspaceRoot"> &
    Partial<Pick<ToolExecutionContext, "externalDirectoryAccess" | "turnSandboxGrants">>,
  state: CommandSandboxState | undefined,
): ExecutionSandboxEnforcement | undefined {
  if (!state?.enforced || input.dangerouslyDisableSandbox === true) return undefined;
  const mode = state.policy.mode;
  if (!isSandboxedCommandMode(mode)) return undefined;
  // Folders allowed outside the project (specs/tool-approvals.md) are writable in workspace-write
  // only; read-only stays read-only.
  const allowedOutside = mode === "workspace-write" ? (context.externalDirectoryAccess?.directories ?? []) : [];
  const extraWritableRoots = [...new Set([...(state.policy.extraWritableRoots ?? []), ...allowedOutside])];
  return {
    mode: mode as ExecutionSandboxEnforcement["mode"],
    network: state.policy.network,
    workspaceRoot: context.workspaceRoot,
    // Multi-folder projects (specs/multi-folder-projects.md): each folder is like the root.
    ...(state.projectFolders?.length ? { additionalWorkspaceRoots: state.projectFolders } : {}),
    ...(extraWritableRoots.length > 0 ? { extraWritableRoots } : {}),
    // Folders the user granted for this turn (specs/request-permissions-tool.md).
    ...(context.turnSandboxGrants?.writableFolders.length
      ? { grantedWritableRoots: [...context.turnSandboxGrants.writableFolders] }
      : {}),
    // Individual Unix-domain sockets the user allowed or denied (row 1898).
    ...(state.policy.allowUnixSockets?.length || state.policy.denyUnixSockets?.length
      ? { unixSockets: { allow: state.policy.allowUnixSockets ?? [], deny: state.policy.denyUnixSockets ?? [] } }
      : {}),
    // Credential brokers ride on the allowlist proxy (specs/credential-broker.md).
    ...(state.policy.network === "allowlist" && state.policy.credentialBrokers?.length
      ? { credentialBrokers: state.policy.credentialBrokers }
      : {}),
  };
}

/**
 * VM isolation (specs/isolated-vm-workspace-v153-row-736.md): when the project runs commands in its
 * local Linux VM, Bash and TerminalStart send the enforcement to the same execution adapter route
 * with `isolation: "vm"`. A VM-isolated command never runs on this Mac: Full access, an escape
 * request and an unenforced sandbox are refused instead of falling back to a host spawn.
 */
export function applyVmIsolation(
  input: { dangerouslyDisableSandbox?: boolean },
  context: Pick<ToolExecutionContext, "toolCallId">,
  state: CommandSandboxState | undefined,
  enforcement: ExecutionSandboxEnforcement | undefined,
  toolName: string,
): ExecutionSandboxEnforcement | undefined {
  if (state?.policy.isolation !== "vm") return enforcement;
  const refuse = (message: string) =>
    createCoreError(CoreErrorType.PermissionDenied, message, {
      context: { toolCallId: context.toolCallId, toolName },
      recoverable: true,
    });
  if (input.dangerouslyDisableSandbox === true) {
    throw refuse("This project runs commands in its isolated VM, so a command cannot run outside it on this Mac.");
  }
  if (!enforcement) {
    throw refuse(
      "This project runs commands in its isolated VM, which needs Read only or Workspace write; the command was not run.",
    );
  }
  return { ...enforcement, isolation: "vm" };
}

/**
 * On-failure retry (specs/command-sandbox.md, "Asking to run outside the sandbox"): after a
 * suspected sandbox denial, and only when the user switched it on, ask whether to run the command
 * once without the sandbox. Resolves true only for an explicit Allow.
 */
export async function askToRetryOutsideSandbox(
  input: { command: string; dangerouslyDisableSandbox?: boolean; run_in_background?: boolean },
  context: Pick<ToolExecutionContext, "sandboxEscalationApproval" | "abortSignal">,
  result: ExecutionResult,
  enforcement: ExecutionSandboxEnforcement | undefined,
  state: CommandSandboxState | undefined,
): Promise<{ asked: false } | { asked: true; allowed: boolean; evidence: string }> {
  if (!enforcement || !state?.enforced || state.policy.retryOnDenial !== true) return { asked: false };
  // A VM-isolated command never runs on this Mac (specs/isolated-vm-workspace-v153-row-736.md).
  if (enforcement.isolation === "vm") return { asked: false };
  if (input.run_in_background || !context.sandboxEscalationApproval || !isLeavingSandboxAllowed(state)) {
    return { asked: false };
  }
  if (result.status !== "failed" && result.status !== "spawn_error") return { asked: false };
  const denial =
    result.status === "spawn_error"
      ? { kind: "startup" as const, evidence: result.error?.message ?? "the sandbox could not start" }
      : detectCommandSandboxDenial({
          exitCode: result.exitCode,
          output: `${result.stdout.text}\n${result.stderr.text}`,
          network: enforcement.network,
        });
  if (!denial) return { asked: false };
  const allowed = await context.sandboxEscalationApproval.ask(
    {
      toolName: SANDBOX_RETRY_TOOL_NAME,
      input: { command: input.command, blocked: denial.evidence, mode: enforcement.mode },
      reason: `The command sandbox blocked this command (${denial.evidence}). Run it once more without the sandbox?`,
    },
    context.abortSignal,
  );
  return { asked: true, allowed, evidence: denial.evidence };
}

/**
 * Privacy filter tool egress (specs/privacy-filter.md, "Tool egress"): a shell command can send
 * data off this Mac unless the command sandbox runs it with network off. Leaving the sandbox,
 * the allowlist proxy, network on and an unsandboxed Mac all count as network.
 */
export async function resolveCommandPrivacyEgress(
  input: unknown,
  context: Pick<ToolExecutionContext, "executionPort" | "workspaceRoot" | "workspaceIdentity" | "turnSandboxGrants">,
): Promise<string | undefined> {
  // Hosts granted for this turn turn network off into an allowlist, which is egress.
  const state = await resolveBashSandboxState(context);
  const request =
    typeof input === "object" && input !== null && (input as Record<string, unknown>).dangerouslyDisableSandbox === true
      ? { dangerouslyDisableSandbox: true }
      : {};
  const enforcement = resolveBashSandboxEnforcement(request, context, state);
  return enforcement?.network === "off" ? undefined : "the network (a shell command)";
}

/** sandbox-exec's exit status when it cannot apply a sandbox (EX_OSERR). */
const NESTED_SANDBOX_EXIT_CODE = 71;

export const NESTED_SANDBOX_HINT =
  "[Command sandbox] This tool tried to start its own sandbox, which cannot run inside Orvlet's command sandbox or private-state guard. For SwiftPM use `swift build --disable-sandbox`.";

/**
 * A hint when a sandboxed or guarded command failed because a tool tried to start its own sandbox
 * (specs/command-sandbox.md, "Nested sandboxes"). The command is never retried without the guard.
 */
export function nestedSandboxHint(result: ExecutionResult, confined: boolean): string | undefined {
  // Only the signature of sandbox-exec itself: exit status 71 (EX_OSERR) and its message on standard
  // error, or, when the command's streams were merged, as the last line of the output. Any command can
  // print that, so the hint never mentions the opt-out (only the Settings row does). The hint is
  // advisory: it names a setting only the user can change.
  if (!confined || !result.exitCode) return undefined;
  const signature = /^sandbox-exec: sandbox_apply: Operation not permitted$/mu;
  const merged = result.stderr.text.trim() === "";
  const errorText = merged ? result.stdout.text : result.stderr.text;
  // SwiftPM reports the nested failure inside its "Invalid manifest" error.
  if (/Invalid manifest/u.test(errorText) && /sandbox-exec: sandbox_apply: Operation not permitted/u.test(errorText)) return NESTED_SANDBOX_HINT;
  if (result.exitCode !== NESTED_SANDBOX_EXIT_CODE) return undefined;
  const lastLine = result.stdout.text.trimEnd().split("\n").at(-1) ?? "";
  return signature.test(result.stderr.text) || (merged && signature.test(lastLine)) ? NESTED_SANDBOX_HINT : undefined;
}

/** Whether the private-state guard applies (on unless the user opted the project out). */
/** The policy's deny-read entries for the execution request (specs/command-sandbox.md, "Deny-read rules"). */
export function denyReadFor(
  state: CommandSandboxState | undefined,
  context: Pick<ToolExecutionContext, "workspaceRoot">,
): ExecutionSandboxPolicy["denyRead"] | undefined {
  const entries = state?.policy.denyRead;
  if (!entries?.length) return undefined;
  return {
    entries: [...entries],
    workspaceRoots: [...(context.workspaceRoot ? [context.workspaceRoot] : []), ...(state?.projectFolders ?? [])],
  };
}

/** The opt-in shell memory cap of the policy for the execution request (row 1845). */
export function memoryFor(state: CommandSandboxState | undefined): ExecutionRequest["memory"] | undefined {
  const limitMb = state?.policy.memoryLimitMb;
  const reap = state?.policy.reapIdleShells === true;
  if (limitMb === undefined && !reap) return undefined;
  return { ...(limitMb !== undefined ? { limitMb } : {}), ...(reap ? { reapIdleBackground: true } : {}) };
}

/** The policy's masked credential files for the execution request (row 1809). */
export function maskedFilesFor(
  state: CommandSandboxState | undefined,
): ExecutionSandboxPolicy["maskedFiles"] | undefined {
  const entries = state?.policy.maskedFiles;
  return entries?.length ? entries.map((entry) => ({ path: entry.path, ...(entry.spans ? { spans: [...entry.spans] } : {}) })) : undefined;
}

export function privateStateGuardFor(state: CommandSandboxState | undefined): boolean {
  return state?.privateStateGuard !== false;
}

/** Note appended to stderr: a suspected denial, a failed sandbox start, or an unusable settings file. */
export function describeBashSandboxOutcome(
  result: ExecutionResult,
  enforcement: ExecutionSandboxEnforcement | undefined,
  state: CommandSandboxState | undefined,
): string | undefined {
  if (state?.settingsError) {
    return `[Command sandbox] ${state.settingsError} Commands run without the sandbox until the file is fixed in Settings > Command sandbox.`;
  }
  if (!enforcement) return undefined;
  if (result.status === "spawn_error" && result.error?.message) {
    return `[Command sandbox] ${result.error.message}`;
  }
  if (result.status !== "failed") return undefined;
  const denial = detectCommandSandboxDenial({
    exitCode: result.exitCode,
    output: `${result.stdout.text}\n${result.stderr.text}`,
    network: enforcement.network,
  });
  return denial
    ? formatCommandSandboxDenialNote({ denial, mode: enforcement.mode, network: enforcement.network })
    : undefined;
}

/**
 * Decisions for the command's requests through the network proxy, when the sandbox runs it in
 * network allowlist mode (specs/command-sandbox.md, "Network allowlist").
 */
export function startBashNetworkAccess(
  command: string,
  context: Pick<ToolExecutionContext, "networkAccessApproval" | "abortSignal">,
  enforcement: ExecutionSandboxEnforcement | undefined,
  state: CommandSandboxState | undefined,
): BashNetworkAccess | undefined {
  if (enforcement?.network !== "allowlist" || !state) return undefined;
  return createBashNetworkAccess({
    policy: state.policy,
    command,
    ...(context.networkAccessApproval ? { approval: context.networkAccessApproval } : {}),
    signal: context.abortSignal,
  });
}
