// Restricted mode for headless and evaluation runs (specs/headless-cli.md, "Restricted mode"): the
// tools a restricted run never offers, and its fixed messages. Pure.
import { APP_CONTROL_TOOL_NAMES } from "./app-control.js";
import { COMPUTER_USE_TOOL_NAMES } from "./computerUse.js";
import { ANDROID_EMULATOR_TOOL_NAME, IOS_SIMULATOR_TOOL_NAME } from "./mobile-devices.js";

/** Shell and code execution. */
const SHELL_AND_CODE_TOOLS = [
  "Bash",
  "TerminalStart",
  "TerminalWrite",
  "TerminalRead",
  "TerminalClose",
  "UserTerminalRead",
  "RunCode",
  "js",
  "Monitor",
  "Debug",
  "RunRoutine",
  "security_scan",
  "security_baseline",
  "security_trace",
  "security_history",
  "security_finding",
  "security_validate",
  "security_review",
  "security_triage",
  "security_compare",
  "security_report",
  "security_hardening",
  "security_export",
  "CreateWorkflow",
  "AmendWorkflow",
  "ResumeWorkflowRun",
  "EvalWorkflowSnippet",
  "TeamDispatch",
  "TeamElect",
] as const;

const NETWORK_TOOLS = ["WebFetch", "WebSearch"] as const;

/** Changes that outlive the run. */
const PERSISTENT_CHANGE_TOOLS = [
  "PluginManager",
  "RequestPermissions",
  "CronCreate",
  "CronUpdate",
  "CronDelete",
] as const;

export const RESTRICTED_MODE_DISALLOWED_TOOLS: readonly string[] = Object.freeze([
  ...SHELL_AND_CODE_TOOLS,
  ...NETWORK_TOOLS,
  ...Object.values(COMPUTER_USE_TOOL_NAMES),
  ...Object.values(APP_CONTROL_TOOL_NAMES),
  IOS_SIMULATOR_TOOL_NAME,
  ANDROID_EMULATOR_TOOL_NAME,
  ...PERSISTENT_CHANGE_TOOLS,
]);

export const RESTRICTED_MODE_NOTICE =
  "Restricted mode: shell, code, network and device tools are off; anything that would ask is denied.";
export const RESTRICTED_MODE_FULL_ACCESS_ERROR =
  "--restricted cannot be combined with Full access (--mode yolo).";
export const RESTRICTED_MODE_SCOPE_ERROR =
  "--restricted can only be used with exec, --prompt, --target or eval.";
export const RESTRICTED_MODE_ENABLE_MCP_ERROR = "--restricted cannot be combined with --enable mcp.";

/** The user's tool deny list plus the restricted list, without duplicates. */
export function withRestrictedModeDisallowedTools(toolDisallowlist: readonly string[] | undefined): string[] {
  return [...new Set([...(toolDisallowlist ?? []), ...RESTRICTED_MODE_DISALLOWED_TOOLS])];
}
