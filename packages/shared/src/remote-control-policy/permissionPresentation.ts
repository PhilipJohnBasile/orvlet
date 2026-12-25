/* eslint-disable max-lines -- Wave 8 integration: every wave 8 approval family (plugin changes, outside-project folders, artifact review, terminal reads) routes through this one describer; its per-family helpers already live in sibling files. */
import { describeResourceOrReviewRequest } from "./permissionArtifactReview.js";
import { splitExtensionToolName, splitMcpToolName } from "./permissionToolNames.js";
import {
  classifyComputerUseAction,
  classifyComputerUseBatchInput,
  isComputerUseBroadReachApp,
  classifyComputerUseKey,
} from "@orvlet/shared";
import { describeNetworkAccessInput } from "./networkAccessPresentation.js";
import { describeGuardedPermissionRequest } from "./permissionPluginChange.js";
import { describeUserTerminalReadRequest } from "./permissionUserTerminal.js";
import { describeBrowserHistoryRequest } from "./permissionBrowserHistory.js";
import { describeExternalDirectoryRequest } from "./permissionExternalDirectory.js";
import { describeMobileDeviceRequest, isMobileDeviceToolName } from "./permissionMobileDevice.js";
import { describeAccountConnectorRequest, isAccountConnectorToolName } from "./permissionAccountConnector.js";
import { describeAppControlRequest, isAppControlPermissionTool } from "./permissionAppControl.js";
import { describeSecurityWorkflowRequest, isSecurityWorkflowPermissionTool } from "./permissionSecurityWorkflow.js";
import { describeRoutineRequest, isRoutineToolName } from "./permissionRoutine.js";

export { SECRET_READ_PERMISSION_REASON } from "./permissionSecretRead.js";
export {
  classifyPermissionReason,
  formatPermissionSummary,
  formatPermissionTitle,
  withPermissionActor,
} from "./permissionPresentationText.js";

/**
 * Plain-English description of a tool approval request.
 *
 * This is the single place that maps raw tool ids (`Bash`, `mcp__node_repl__js`,
 * `computer_use_click`, ...) and their inputs to what the user is asked to approve: a short action
 * ("Run a shell command"), the exact subject (command, URL, file, app), and why Orvlet asks. The
 * permission panel, the OS notification and the waiting-approvals list all use it, so the raw
 * policy reasons produced by the permission service ("High risk tools require explicit approval")
 * never reach the user.
 */

export type { PermissionMessage, PermissionPresentation, PermissionRoutineDetails, PermissionRoutineStep, PermissionTarget, PermissionTargetKind } from "./permissionPresentationTypes.js";
import type { PermissionMessage, PermissionPresentation, PermissionRoutineDetails, PermissionRoutineStep, PermissionTarget, PermissionTargetKind } from "./permissionPresentationTypes.js";

import { patchFilePaths } from "./patchFilePaths.js";

const BROWSER_TOOL_NAMES = new Set(["mcp__node_repl__js"]);
const SHELL_TOOL_NAMES = new Set(["bash", "shell", "execute", "terminal"]);
const FILE_WRITE_TOOL_NAMES = new Set([
  "write",
  "edit",
  "multiedit",
  "applypatch",
  "apply_patch",
  "ast_edit",
  "hashlineedit",
  "notebookedit",
  "security_baseline",
  "security_finding",
  "security_review",
  "security_report",
]);
const FILE_READ_TOOL_NAMES = new Set([
  "read",
  "glob",
  "grep",
  "ls",
  "ast_grep",
  "security_scan",
  "resolveconflicts",
  "security_trace",
  "security_history",
  "security_triage",
  "security_compare",
]);

const MAX_TARGETS = 3;
const MAX_TARGET_CHARS = 300;

/** Kinds of held account steps (browserAccountActionKindSchema in @orvlet/shared). */
const ACCOUNT_ACTION_KIND_LABELS: Record<string, string> = {
  "password-field": "Password field",
  "verification-code-field": "Verification code field",
  "payment-card-field": "Payment card field",
  "account-form-submit": "Sign-in or account form",
  "page-script-on-account-page": "Page with a password or card field",
};
/** Steps your browser permissions ask about (row 1806): a download or a file upload. */
const AGENT_BROWSER_STEP_KINDS = new Set(["agent-download", "agent-upload"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(record: Record<string, unknown> | null, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function clip(value: string): string {
  return value.length > MAX_TARGET_CHARS ? `${value.slice(0, MAX_TARGET_CHARS - 1)}…` : value;
}

function readStringArray(input: Record<string, unknown> | null, key: string): string[] {
  const value = input?.[key];
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];
}

function message(id: string, values?: Record<string, string | number>): PermissionMessage {
  return values ? { id, values } : { id };
}

function target(kind: PermissionTargetKind, labelId: string, value: string): PermissionTarget {
  return { kind, label: message(labelId), value: clip(value) };
}

/** http(s) URLs written literally in browser step code, in order, without duplicates. */
export function extractLiteralUrls(code: string): string[] {
  const urls: string[] = [];
  for (const match of code.matchAll(/https?:\/\/[^\s"'`<>)\\]+/giu)) {
    const url = match[0].replace(/[.,;]+$/u, "");
    if (!urls.includes(url)) urls.push(url);
  }
  return urls;
}

function displayUrl(url: string): string {
  try {
    const parsed = new URL(url);
    // Never show embedded credentials; they are not part of what the user approves.
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return url;
  }
}

function humanizeIdentifier(value: string): string {
  return value
    .replace(/[_-]+/gu, " ")
    .replace(/([a-z])([A-Z])/gu, "$1 $2")
    .trim();
}

/** One line per batch action for the approval prompt, e.g. `1. click element 3; 2. type 5 characters`. */
export function describeComputerUseBatchActions(actions: readonly unknown[]): string {
  return actions
    .slice(0, 20)
    .map((action, index) => {
      const value = (action ?? {}) as Record<string, unknown>;
      const kind = typeof value.action === "string" ? value.action : "action";
      const detail =
        kind === "press_key" && typeof value.key === "string"
          ? ` ${value.key}`
          : kind === "type_text" && typeof value.text === "string"
            ? ` "${value.text.length > 60 ? `${value.text.slice(0, 60)}…` : value.text}"`
            : kind === "select_menu_item" && Array.isArray(value.path)
              ? ` ${value.path.join(" > ")}`
              : kind === "click" && typeof value.element_index === "number"
                ? ` element ${value.element_index}`
                : "";
      return `${index + 1}. ${kind.replace(/_/gu, " ")}${detail}`;
    })
    .join("; ");
}

function computerUseActionId(toolName: string): string {
  switch (toolName) {
    case "computer_use_open_app":
      return "permission.action.computerUse.openApp";
    case "computer_use_type_text":
      return "permission.action.computerUse.typeText";
    case "computer_use_press_key":
      return "permission.action.computerUse.pressKey";
    case "computer_use_click":
      return "permission.action.computerUse.click";
    case "computer_use_scroll":
      return "permission.action.computerUse.scroll";
    case "computer_use_drag":
      return "permission.action.computerUse.drag";
    case "computer_use_screenshot":
    case "computer_use_get_app_state":
    case "computer_use_zoom":
    case "computer_use_list_menu_items":
    case "computer_use_find_elements":
    case "computer_use_find_text":
    case "computer_use_read_text":
      return "permission.action.computerUse.read";
    case "computer_use_hover":
      return "permission.action.computerUse.hover";
    case "computer_use_perform_action":
      return "permission.action.computerUse.performAction";
    case "computer_use_set_value":
      return "permission.action.computerUse.setValue";
    case "computer_use_select_option":
      return "permission.action.computerUse.selectOption";
    case "computer_use_move_to_display":
      return "permission.action.computerUse.moveToDisplay";
    case "computer_use_set_full_screen":
      return "permission.action.computerUse.setFullScreen";
    case "computer_use_highlight":
      return "permission.action.computerUse.highlight";
    case "computer_use_select_menu_item":
      return "permission.action.computerUse.selectMenuItem";
    case "computer_use_batch":
      return "permission.action.computerUse.batch";
    case "computer_use_clipboard_read":
      return "permission.action.computerUse.clipboardRead";
    case "computer_use_clipboard_write":
      return "permission.action.computerUse.clipboardWrite";
    default:
      return "permission.action.computerUse.control";
  }
}

const DEBUG_ACTION_IDS: Record<string, string> = {
  launch: "permission.action.debug.launch",
  attach: "permission.action.debug.attach",
  evaluate: "permission.action.debug.evaluate",
  continue: "permission.action.debug.resume",
  step_over: "permission.action.debug.step",
  step_in: "permission.action.debug.step",
  step_out: "permission.action.debug.step",
  set_breakpoint: "permission.action.debug.breakpoint",
};

/** The Debug tool (specs/debugging.md "Approvals and the sandbox"). */
function describeDebugRequest(input: Record<string, unknown> | null): PermissionPresentation {
  const action = readString(input, "action") ?? "";
  const targets: PermissionTarget[] = [];
  const program = readString(input, "program");
  if (program) {
    const args = Array.isArray(input?.args) ? input.args.filter((arg): arg is string => typeof arg === "string") : [];
    targets.push(target("program", "permission.target.program", [program, ...args].join(" ")));
  }
  const pid = typeof input?.pid === "number" ? input.pid : undefined;
  const host = readString(input, "host");
  const port = typeof input?.port === "number" ? input.port : undefined;
  if (pid !== undefined) targets.push(target("process", "permission.target.process", String(pid)));
  else if (host && port !== undefined) targets.push(target("process", "permission.target.process", `${host}:${port}`));
  const expression = readString(input, "expression");
  if (expression) targets.push(target("expression", "permission.target.expression", expression));
  const condition = readString(input, "condition") ?? readString(input, "hit_condition");
  if (condition) targets.push(target("expression", "permission.target.condition", condition));
  const file = readString(input, "file");
  if (file && typeof input?.line === "number") targets.push(target("file", "permission.target.file", `${file}:${input.line}`));
  return {
    category: "debug",
    action: message(DEBUG_ACTION_IDS[action] ?? "permission.action.debug.other"),
    title: message("permission.title.debug"),
    risk: message("permission.risk.debug"),
    targets: targets.slice(0, MAX_TARGETS),
  };
}

function withTitle(presentation: Omit<PermissionPresentation, "title">, titleId: string): PermissionPresentation {
  return { ...presentation, title: message(titleId) };
}

export function describePermissionRequest(params: {
  toolName: string | null | undefined;
  input: unknown;
  /** The request's policy reason, when known; only used to recognize the secret-file ask. */
  reason?: string | null;
}): PermissionPresentation {
  const toolName = params.toolName?.trim() ?? "";
  const normalized = toolName.toLowerCase();
  const input = isRecord(params.input) ? params.input : null;
  const rawInputString = typeof params.input === "string" ? params.input.trim() : undefined;
  const description = readString(input, "description") ?? readString(input, "title");

  // MCP resource tools name the server and resource (specs/mcp-resources.md).
  // Paths outside the project name the folder (specs/tool-approvals.md, "Files outside the project").
  const early =
    describeGuardedPermissionRequest(params) ??
    describeExternalDirectoryRequest(params) ??
    describeResourceOrReviewRequest(toolName, params.input) ??
    describeUserTerminalReadRequest(toolName, params.input) ??
    describeBrowserHistoryRequest(toolName, params.input);
  if (early) return early;
  if (isRoutineToolName(toolName)) return describeRoutineRequest(toolName, input);

  // A workflow step's output held for a person (specs/workflow-approval-gates.md): Allow releases it, Deny stops the run.
  if (toolName === "WorkflowRelease") {
    const step = readString(input, "step") ?? "this step";
    const summary = readString(input, "summary");
    return {
      category: "other",
      action: message("permission.action.workflowRelease"),
      title: message("permission.title.workflowRelease", { step }),
      risk: message("permission.risk.workflowRelease"),
      targets: [
        target("step", "permission.target.workflowStep", step),
        ...(summary ? [target("text", "permission.target.workflowReleaseSummary", summary)] : []),
      ],
    };
  }
  // Widening the command sandbox (specs/request-permissions-tool.md; specs/command-sandbox.md,
  // "Asking to run outside the sandbox"): Allow once or Deny.
  if (toolName === "SandboxRetry") {
    const command = readString(input, "command");
    const blocked = readString(input, "blocked");
    return {
      category: "sandboxEscalation",
      action: message("permission.action.sandboxRetry"),
      title: message("permission.title.sandboxRetry"),
      risk: message("permission.risk.sandboxRetry"),
      targets: [
        ...(command ? [target("command", "permission.target.command", command)] : []),
        ...(blocked ? [target("text", "permission.target.sandboxBlocked", blocked)] : []),
      ],
    };
  }
  // Account steps in a web page stay with the user
  // (specs/browser-account-actions-v153-row-1374.md): Allow once or Deny, never a typed value.
  if (toolName === "BrowserAccountAction") {
    const step = isRecord(input?.accountAction) ? input.accountAction : null;
    const origin = readString(step, "origin");
    const field = readString(step, "target");
    const what = readString(step, "step");
    const kind = readString(step, "kind");
    const kindLabel = kind ? ACCOUNT_ACTION_KIND_LABELS[kind] : undefined;
    const agentStep = kind !== undefined && AGENT_BROWSER_STEP_KINDS.has(kind);
    return {
      category: "browser",
      action: message(agentStep ? "permission.action.browserAgentStep" : "permission.action.browserAccountAction"),
      title: message(agentStep ? `permission.title.browserAgentStep.${kind === "agent-upload" ? "upload" : "download"}` : "permission.title.browserAccountAction"),
      risk: message(agentStep ? "permission.risk.browserAgentStep" : "permission.risk.browserAccountAction"),
      targets: [
        ...(origin ? [target("url", "permission.target.site", origin)] : []),
        ...(kindLabel ? [target("text", "permission.target.accountField", field ? `${kindLabel} ("${field}")` : kindLabel)] : []),
        ...(what ? [target("step", "permission.target.accountStep", what)] : []),
      ],
      highRisk: true,
    };
  }
  // A click or typing step on an outside page that the safety reviewer re-checks (row 1771).
  if (toolName === "BrowserWriteAction") {
    const step = isRecord(input?.accountAction) ? input.accountAction : null;
    const origin = readString(step, "origin");
    const what = readString(step, "step") ?? "act";
    return {
      category: "browser",
      action: message("permission.action.browserWriteAction"),
      title: message("permission.title.browserWriteAction", { step: what, site: origin ?? "an outside page" }),
      risk: message("permission.risk.browserWriteAction"),
      targets: [
        ...(origin ? [target("url", "permission.target.site", origin)] : []),
        target("step", "permission.target.accountStep", what),
      ],
    };
  }
  if (toolName === "RequestPermissions") {
    const folders = readStringArray(input, "writableFolders");
    const hosts = readStringArray(input, "networkHosts");
    const reason = readString(input, "reason");
    return {
      category: "sandboxEscalation",
      action: message("permission.action.requestPermissions"),
      title: message("permission.title.requestPermissions"),
      risk: message("permission.risk.requestPermissions"),
      targets: [
        ...folders.map((folder) => target("file", "permission.target.writableFolder", folder)),
        ...hosts.map((host) => target("host", "permission.target.host", host)),
      ],
      ...(reason ? { stepDescription: reason } : {}),
    };
  }

  if (toolName === "NetworkAccess") {
    // Command sandbox network allowlist ask (specs/command-sandbox.md, "Asking").
    const ask = describeNetworkAccessInput(input);
    return {
      category: "networkAccess",
      action: message("permission.action.networkAccess"),
      title: message("permission.title.networkAccess", { host: ask.host }),
      risk: message("permission.risk.networkAccess"),
      targets: ask.targets.map((entry) => target(entry.kind, entry.labelId, entry.value)),
    };
  }

  if (BROWSER_TOOL_NAMES.has(toolName)) {
    const code = readString(input, "code") ?? rawInputString;
    const urls = code ? extractLiteralUrls(code).slice(0, MAX_TARGETS) : [];
    return withTitle(
      {
        category: "browser",
        action: message("permission.action.browser"),
        risk: message("permission.risk.browser"),
        targets: urls.map((url) => target("url", "permission.target.site", displayUrl(url))),
        ...(description ? { stepDescription: description } : {}),
        ...(code ? { code } : {}),
      },
      "permission.title.browser",
    );
  }

  if (SHELL_TOOL_NAMES.has(normalized)) {
    const command = readString(input, "command") ?? rawInputString;
    return withTitle(
      {
        category: "shell",
        action: message("permission.action.shell"),
        risk: message("permission.risk.shell"),
        targets: command ? [target("command", "permission.target.command", command)] : [],
        ...(readString(input, "description")
          ? { stepDescription: readString(input, "description") }
          : {}),
      },
      "permission.title.shell",
    );
  }

  // RemoteExec (specs/remote-exec-environments.md, "Permission"): the approval names the runner
  // environment and shows the command, which runs on that machine rather than on this Mac.
  if (toolName === "RemoteExec") {
    const environment = readString(input, "environment");
    const command = readString(input, "command");
    return {
      category: "shell",
      action: message("permission.action.remoteExec"),
      title: environment
        ? message("permission.title.remoteExec", { environment })
        : message("permission.title.remoteExecUnknown"),
      risk: message("permission.risk.remoteExec"),
      targets: [
        ...(environment ? [target("host", "permission.target.runnerEnvironment", environment)] : []),
        ...(command ? [target("command", "permission.target.command", command)] : []),
      ],
      ...(description ? { stepDescription: description } : {}),
    };
  }

  // Interactive terminals (specs/interactive-terminals.md): the start is a shell command; each write
  // names the program (carried in the terminal id) and the exact text or key.
  if (toolName === "TerminalStart") {
    const command = readString(input, "command");
    return withTitle(
      {
        category: "shell",
        action: message("permission.action.terminalStart"),
        risk: message("permission.risk.shell"),
        targets: command ? [target("command", "permission.target.command", command)] : [],
        ...(description ? { stepDescription: description } : {}),
      },
      "permission.title.terminalStart",
    );
  }

  if (toolName === "TerminalWrite") {
    const terminalId = readString(input, "terminal_id") ?? "";
    const program = /^term_([A-Za-z0-9.+-]{1,32})_[0-9a-f]{12}$/u.exec(terminalId)?.[1];
    const key = readString(input, "key");
    const text = typeof input?.input === "string" ? input.input : undefined;
    const targets: PermissionTarget[] = [];
    if (program) targets.push(target("program", "permission.target.program", program));
    if (key) targets.push(target("keys", "permission.target.keys", key));
    else if (text !== undefined) targets.push(target("text", "permission.target.text", text.length > 0 ? text : "(Enter)"));
    return withTitle(
      {
        category: "shell",
        action: message("permission.action.terminalWrite", { program: program ?? "a program" }),
        risk: message("permission.risk.terminalWrite"),
        targets,
      },
      "permission.title.terminalWrite",
    );
  }

  if (normalized === "webfetch") {
    const url = readString(input, "url");
    return withTitle(
      {
        category: "webFetch",
        action: message("permission.action.webFetch"),
        risk: message("permission.risk.webFetch"),
        targets: url ? [target("url", "permission.target.url", displayUrl(url))] : [],
      },
      "permission.title.webFetch",
    );
  }

  if (normalized === "websearch") {
    const query = readString(input, "query");
    return withTitle(
      {
        category: "webSearch",
        action: message("permission.action.webSearch"),
        risk: message("permission.risk.webSearch"),
        targets: query ? [target("query", "permission.target.query", query)] : [],
      },
      "permission.title.webSearch",
    );
  }

  if (FILE_WRITE_TOOL_NAMES.has(normalized)) {
    const file =
      readString(input, "file_path") ??
      readString(input, "notebook_path") ??
      // security_baseline: the baseline file it writes, not the folder it scans.
      readString(input, "baseline") ??
      // security_report: the folder it writes the reports to.
      readString(input, "out_dir") ??
      // security_finding and security_review: the SARIF file or ledger they write.
      readString(input, "sarif") ??
      readString(input, "ledger") ??
      readString(input, "path");
    // A patch names its files in its headers (specs/patch-and-structural-edit-tools.md).
    const files = file ? [file] : patchFilePaths(readString(input, "patch_text"));
    const presentation = {
      category: "fileWrite" as const,
      action: message("permission.action.fileWrite"),
      risk: message("permission.risk.fileWrite"),
      targets: files.slice(0, MAX_TARGETS).map((path) => target("file", "permission.target.file", path)),
    };
    // A multi-file patch asks once for all of its files.
    return files.length > 1
      ? { ...presentation, title: message("permission.title.fileWrites", { count: files.length }) }
      : withTitle(presentation, "permission.title.fileWrite");
  }

  if (FILE_READ_TOOL_NAMES.has(normalized)) {
    const file =
      readString(input, "file_path") ?? readString(input, "path") ?? readString(input, "pattern");
    return withTitle(
      {
        category: "fileRead",
        action: message("permission.action.fileRead"),
        risk: message("permission.risk.fileRead"),
        targets: file ? [target("file", "permission.target.file", file)] : [],
      },
      "permission.title.fileRead",
    );
  }

  if (normalized.startsWith("computer_use_")) {
    // Approval semantics are unchanged (per app, high-risk key combos every time); only the copy
    // names the app and the exact action.
    const app = readString(input, "app");
    const key = readString(input, "key");
    const text =
      typeof input?.text === "string" && input.text.length > 0
        ? input.text
        : normalized === "computer_use_set_value" && typeof input?.value === "string"
          ? input.value
          : undefined;
    const modifiers = Array.isArray(input?.modifiers)
      ? input.modifiers.filter((part): part is string => typeof part === "string")
      : [];
    const accessibilityAction = normalized === "computer_use_perform_action" ? readString(input, "action") : undefined;
    const highRiskKey =
      normalized === "computer_use_press_key" && key !== undefined && classifyComputerUseKey(key) !== "normal";
    const clipboardRead = normalized === "computer_use_clipboard_read";
    const clipboard = clipboardRead || normalized === "computer_use_clipboard_write";
    const path = Array.isArray(input?.path) ? input.path.filter((part): part is string => typeof part === "string") : [];
    const batchActions = Array.isArray(input?.actions) ? input.actions : [];
    // Pasting into a terminal, high-risk menu items and batches containing such actions ask every
    // time too (specs/computer-use.md); the copy says why.
    const highRiskAction =
      !highRiskKey &&
      !clipboard &&
      ((normalized === "computer_use_press_key" && key !== undefined &&
        classifyComputerUseAction(app ?? "", { method: "pressKey", key }) !== "normal") ||
        (normalized === "computer_use_select_menu_item" &&
          classifyComputerUseAction(app ?? "", { method: "selectMenuItem", path }) !== "normal") ||
        (normalized === "computer_use_batch" && classifyComputerUseBatchInput(input) !== "normal"));
    const targets: PermissionTarget[] = [];
    if (app) targets.push(target("app", "permission.target.app", app));
    if (key) targets.push(target("keys", "permission.target.keys", key));
    if (modifiers.length > 0) targets.push(target("keys", "permission.target.heldKeys", modifiers.join("+")));
    if (accessibilityAction) {
      targets.push(target("actions", "permission.target.accessibilityAction", accessibilityAction.replace(/_/gu, " ")));
    }
    if (path.length > 0) targets.push(target("menu", "permission.target.menuItem", path.join(" > ")));
    if (batchActions.length > 0) {
      targets.push(target("actions", "permission.target.actions", describeComputerUseBatchActions(batchActions)));
    }
    if (text) targets.push(target("text", "permission.target.text", text));
    return {
      category: "computerUse",
      action: message(computerUseActionId(normalized), {
        app: app ?? "the app",
        key: key ?? "keys",
      }),
      title: clipboard
        ? message("permission.title.computerUseClipboard")
        : app
          ? message("permission.title.computerUse", { app })
          : message("permission.title.computerUseUnknownApp"),
      risk: highRiskKey
        ? message("permission.risk.computerUse.highRiskKey")
        : clipboardRead
          ? message("permission.risk.computerUse.clipboardRead")
          : highRiskAction
            ? message("permission.risk.computerUse.highRiskAction")
            : clipboard
              ? message("permission.risk.computerUse.clipboardWrite")
              : message("permission.risk.computerUse"),
      targets,
      ...(app ? { app } : {}),
      ...(app && !clipboard && isComputerUseBroadReachApp(app)
        ? { warning: message("permission.warning.computerUse.broadReach", { app }) }
        : {}),
      ...(highRiskKey || highRiskAction || clipboardRead ? { highRisk: true } : {}),
    };
  }

  if (toolName === "Debug") {
    return describeDebugRequest(input);
  }

  if (isMobileDeviceToolName(toolName)) return describeMobileDeviceRequest(toolName, input);
  if (isAccountConnectorToolName(toolName)) return describeAccountConnectorRequest(toolName, input);
  if (isAppControlPermissionTool(toolName)) return describeAppControlRequest(toolName, input);
  if (isSecurityWorkflowPermissionTool(toolName)) return describeSecurityWorkflowRequest(toolName, input);

  if (normalized === "agent" || normalized === "task") {
    return withTitle(
      {
        category: "subagent",
        action: message("permission.action.subagent"),
        risk: message("permission.risk.subagent"),
        targets: [],
        ...(description ? { stepDescription: description } : {}),
      },
      "permission.title.subagent",
    );
  }

  if (normalized === "skill") {
    const skill = readString(input, "skill") ?? readString(input, "name");
    return withTitle(
      {
        category: "skill",
        action: message("permission.action.skill"),
        risk: message("permission.risk.generic"),
        targets: skill ? [target("tool", "permission.target.skill", skill)] : [],
      },
      "permission.title.skill",
    );
  }

  const mcp = splitMcpToolName(toolName);
  if (mcp) {
    const url = readString(input, "url");
    return {
      category: "mcp",
      action: message("permission.action.mcp", {
        tool: humanizeIdentifier(mcp.tool),
        server: humanizeIdentifier(mcp.server),
      }),
      title: message("permission.title.generic"),
      risk: message("permission.risk.mcp"),
      targets: url ? [target("url", "permission.target.url", displayUrl(url))] : [],
      ...(description ? { stepDescription: description } : {}),
    };
  }

  // Extension tools (specs/extensions.md) name their extension; other tools only themselves.
  const extension = splitExtensionToolName(toolName);
  return {
    category: "other",
    action: extension
      ? message("permission.action.extension", { tool: humanizeIdentifier(extension.tool), extension: extension.extension })
      : message("permission.action.other", { tool: toolName ? humanizeIdentifier(toolName) : "a tool" }),
    title: message("permission.title.generic"),
    risk: message(extension ? "permission.risk.extension" : "permission.risk.generic"),
    targets: [],
    ...(description ? { stepDescription: description } : {}),
  };
}
