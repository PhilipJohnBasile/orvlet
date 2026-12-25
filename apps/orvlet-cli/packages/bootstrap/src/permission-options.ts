import { AGENT_ALLOW_ALWAYS_REASON, type PermissionOptionsPolicy, type PermissionUpdate } from "@orvlet/contracts";
import {
  NODE_REPL_JS_TOOL_NAME,
  browserSiteGrantReason,
  browserSiteHostOf,
  browserSiteOriginOf,
  webFetchRuleSubjects,
} from "@orvlet/core";
import { COMPUTER_USE_DISPATCH_APPROVAL_MINUTES, type OrvletPermissionOption } from "@orvlet/shared";

const PROJECT_RULE_INPUT_KEYS = ["command", "url", "file_path", "path", "pattern"] as const;

// Ordinary interaction permission The user refuses to need to clearly notify the model tool not performed,
// and wait for the user’s follow-up instructions; reason At the same time as provider-visible tool_result.content.
export const PERMISSION_DENIED_BY_USER_CONTENT =
  "Permission denied by the user. The requested tool call was not executed and no file or state changes from it were applied. Pause here and ask or wait for the user's direction.";

export function buildPermissionDeniedContent(feedback?: string): string {
  const trimmed = feedback?.trim();
  return trimmed
    ? `${PERMISSION_DENIED_BY_USER_CONTENT} To tell you how to proceed, the user said:\n${trimmed}`
    : PERMISSION_DENIED_BY_USER_CONTENT;
}

/**
 * The identification, internal type and display name of the session authorization option.
 * optionId on v4 wire It is transmitted ( broker and in the exactness of it; kind is CLI the internal value, v4 The project shows it
 * Closed in `allowAlways`; name is GUI Local matching key ( PermissionDialog The whole name The screenshots).
 */
const SESSION_ALLOW_PERMISSION_OPTION_ID = "allowSession";
export const SESSION_ALLOW_PERMISSION_OPTION_KIND = "allow_session";
const SESSION_ALLOW_PERMISSION_OPTION_NAME = "Always allow in this session";

/**
 * Per-task browser site option ("Allow browser steps on <host> in this task"). optionId travels on
 * the v4 wire and is matched exactly by the broker; kind is CLI-internal and projects to the v4
 * kind `allowAlways`. The option carries no permissionUpdates: the grant is in memory for this
 * task only, and its origin comes from the server-computed request, never from the client.
 */
export const BROWSER_SITE_PERMISSION_OPTION_ID = "allowSite";
export const BROWSER_SITE_PERMISSION_OPTION_KIND = "allow_site";
/** "Always allow <host>" (row 1771): saved per site in Settings > Browser; the origin is the server-computed one. */
export const BROWSER_SITE_ALWAYS_OPTION_ID = "allowSiteAlways";
export const BROWSER_SITE_ALWAYS_OPTION_KIND = "allow_site_always";

/**
 * "Allow <folder> for this task" (specs/tool-approvals.md, "Files outside the project"). The option's
 * response carries the server-computed `ExternalDirectory` rules; the broker turns them into
 * in-memory session grants and never persists them.
 */
export const EXTERNAL_DIRECTORY_TASK_OPTION_ID = "allowDirectoryTask";
/** "Allow <host> for this session" (row 1817): the same in-memory grant of server-computed rules, for one host. */
export const NETWORK_ACCESS_SESSION_OPTION_ID = "allowNetworkSession";
/** "Allow <app> for 30 minutes" (row 1936): the same in-memory grant of server-computed rules, with an expiry applied by the core. */
export const TIMED_APP_OPTION_ID = "allowTimedApp";

function appOf(input: unknown): string | undefined {
  const app = asRecord(input)?.app;
  return typeof app === "string" && app.trim() ? app.trim() : undefined;
}
export const EXTERNAL_DIRECTORY_TASK_OPTION_KIND = "allow_directory_task";

function externalDirectoriesOf(updates: PermissionUpdate[] | undefined): string[] {
  const directories: string[] = [];
  for (const update of updates ?? []) {
    if (update.type !== "addRules") continue;
    for (const rule of update.rules) {
      if (rule.toolName === "ExternalDirectory" && rule.ruleContent) directories.push(rule.ruleContent);
    }
  }
  return directories;
}

function folderLabel(directories: readonly string[]): string {
  if (directories.length === 1) return directories[0]!;
  return directories.length === 0 ? "this folder" : `these ${directories.length} folders`;
}

interface PermissionOptionSource {
  input?: unknown;
  suggestedPermissionUpdates?: PermissionUpdate[];
  optionsPolicy?: PermissionOptionsPolicy;
  toolName: string;
  /** Server-computed origin for the per-task browser site option. */
  browserSiteOrigin?: string;
  /** Subagent-origin asks never offer the per-task browser site option. */
  origin?: unknown;
}

/**
 * The origin the browser site option covers for this request, or undefined when the option must
 * not be offered: only node_repl `js` asks of the task itself, with a server-computed http(s)
 * origin, and only when the tool's options policy does not forbid "always allow".
 */
export function browserSitePermissionOptionOrigin(
  source: PermissionOptionSource,
): string | undefined {
  if (source.toolName !== NODE_REPL_JS_TOOL_NAME) return undefined;
  if (source.origin) return undefined;
  if (
    source.optionsPolicy === "no-always-allow" ||
    source.optionsPolicy === "plugin-change" ||
    source.optionsPolicy === "sandbox-escalation" ||
    source.optionsPolicy === "account-action"
  ) {
    return undefined;
  }
  return browserSiteOriginOf(source.browserSiteOrigin);
}

function buildBrowserSitePermissionOption(
  source: PermissionOptionSource,
): OrvletPermissionOption[] {
  const origin = browserSitePermissionOptionOrigin(source);
  const host = origin ? browserSiteHostOf(origin) : undefined;
  if (!origin || !host) return [];
  return [
    {
      description: `Do not ask again in this task for browser-only steps on ${origin}. Other code, other sites, uploads, downloads and page scripts still ask.`,
      kind: BROWSER_SITE_PERMISSION_OPTION_KIND,
      name: `Allow browser steps on ${host} in this task`,
      optionId: BROWSER_SITE_PERMISSION_OPTION_ID,
      response: {
        decision: "allow",
        reason: browserSiteGrantReason(origin),
      },
    },
    {
      description: `Do not ask again for browser-only steps on ${host} or its subdomains. Revoke it in Settings > Browser.`,
      kind: BROWSER_SITE_ALWAYS_OPTION_KIND,
      name: `Always allow ${host}`,
      optionId: BROWSER_SITE_ALWAYS_OPTION_ID,
      response: {
        decision: "allow",
        reason: `Always allowed on ${host}`,
      },
    },
  ];
}

/**
 * "Always allow in this session" for an MCP tool (specs/approval-controls.md, "MCP tools: allow for
 * this session", row 1826). Offered next to the project option for a connector tool only; the
 * broker turns it into an in-memory grant of exactly that tool, which ends with the session.
 */
function buildMcpSessionOption(source: PermissionOptionSource): OrvletPermissionOption[] {
  if (!source.toolName.startsWith("mcp__") || source.toolName === NODE_REPL_JS_TOOL_NAME) return [];
  if (source.optionsPolicy !== undefined) return [];
  return [
    {
      description: "Do not ask again for this tool in this session",
      kind: SESSION_ALLOW_PERMISSION_OPTION_KIND,
      name: SESSION_ALLOW_PERMISSION_OPTION_NAME,
      optionId: SESSION_ALLOW_PERMISSION_OPTION_ID,
      response: { decision: "allow" as const, reason: "Approved for this session" },
    },
  ];
}

/**
 * v3 and v4 Shared purely authorization options are displayed. placed outside the protocol directory, avoid v4 Authority projections opposed to depend on the old agreement.
 */
export function buildProtocolPermissionOptions(
  source: PermissionOptionSource,
): OrvletPermissionOption[] {
  if (source.optionsPolicy === "artifact-review") return buildArtifactReviewOptions();
  const permissionUpdates = source.suggestedPermissionUpdates?.length
    ? source.suggestedPermissionUpdates
    : defaultPermissionUpdates(source);
  return [
    {
      kind: "allow_once",
      name: "Allow once",
      optionId: "allow_once",
      response: {
        decision: "allow",
        reason: "Approved once",
      },
    },
    // The tool can be declared no-always-allow: When each call is different code, the permanent rule is not"Remember this decision",
    // This confirmation must be permanently closed. session-always-allow Substitute to the session function area without confirmation: response by R
    // **no** permissionUpdates — wire on orvletPermissionUpdateSchema is strict, session semantics
    // broker In response to being sessionPermissionUpdates (It’s a good idea and it’s not going to fall under the rules of the project.)
    // A plugin change is approved once at a time (specs/plugin-manager-tool.md).
    // Widening the command sandbox is approved once at a time (specs/request-permissions-tool.md).
    // An account step in a web page is approved once at a time
    // (specs/browser-account-actions-v153-row-1374.md).
    ...(source.optionsPolicy === "no-always-allow" ||
    source.optionsPolicy === "plugin-change" ||
    source.optionsPolicy === "sandbox-escalation" ||
    source.optionsPolicy === "reviewed-step" ||
    source.optionsPolicy === "account-action"
      ? []
      : source.optionsPolicy === "secret-read"
        ? [
            // Exactly the files of this ask (SecretRead rules); never a broader tool rule and never
            // Full access (specs/tool-approvals.md, "Files that may contain secrets").
            {
              description: "Do not ask again before reading this file in this project",
              kind: "allow_always" as const,
              name: "Always allow reading this file in this project",
              optionId: "allow_project",
              response: {
                decision: "allow" as const,
                permissionUpdates,
                reason: "Approved for this project",
              },
            },
          ]
      : source.optionsPolicy === "external-directory"
        ? [
            // Exactly the folders of this ask; never Full access (specs/tool-approvals.md).
            {
              description: "Do not ask again for files in this folder while this task runs",
              kind: EXTERNAL_DIRECTORY_TASK_OPTION_KIND,
              name: `Allow ${folderLabel(externalDirectoriesOf(permissionUpdates))} for this task`,
              optionId: EXTERNAL_DIRECTORY_TASK_OPTION_ID,
              response: {
                decision: "allow" as const,
                permissionUpdates,
                reason: "Approved for this folder in this task",
              },
            },
            {
              description: "Do not ask again for files in this folder in this project",
              kind: "allow_always" as const,
              name: `Allow ${folderLabel(externalDirectoriesOf(permissionUpdates))} for this project`,
              optionId: "allow_project",
              response: {
                decision: "allow" as const,
                permissionUpdates,
                reason: "Approved for this folder in this project",
              },
            },
          ]
      : source.optionsPolicy === "timed-session-allow"
        ? [
            // Exactly the app of this ask, for 30 minutes (row 1936); never a project rule or Full access.
            {
              description: `Do not ask again for this app for ${COMPUTER_USE_DISPATCH_APPROVAL_MINUTES} minutes`,
              kind: EXTERNAL_DIRECTORY_TASK_OPTION_KIND,
              name: `Allow ${appOf(source.input) ?? "this app"} for ${COMPUTER_USE_DISPATCH_APPROVAL_MINUTES} minutes`,
              optionId: TIMED_APP_OPTION_ID,
              response: {
                decision: "allow" as const,
                permissionUpdates,
                reason: `Approved for ${COMPUTER_USE_DISPATCH_APPROVAL_MINUTES} minutes`,
              },
            },
          ]
      : source.optionsPolicy === "network-access"
        ? [
            {
              description: "Do not ask again for this host while this task runs",
              kind: EXTERNAL_DIRECTORY_TASK_OPTION_KIND,
              name: `Allow ${networkAccessHost(source.input) ?? "this host"} for this session`,
              optionId: NETWORK_ACCESS_SESSION_OPTION_ID,
              response: {
                decision: "allow" as const,
                permissionUpdates,
                reason: "Approved for this session",
              },
            },
            // Exactly the host of this ask (a NetworkAccess rule); never a wildcard and never
            // Full access (specs/command-sandbox.md, "Network allowlist").
            {
              description: "Do not ask again for this host in this project",
              kind: "allow_always" as const,
              name: `Always allow ${networkAccessHost(source.input) ?? "this host"} in this project`,
              optionId: "allow_project",
              response: {
                decision: "allow" as const,
                permissionUpdates,
                reason: "Approved for this project",
              },
            },
          ]
      : source.optionsPolicy === "agent-allow-always"
        ? [
            {
              description: "Allow this and let the agent remember its own always-allow rule. Orvlet stores nothing.",
              kind: "allow_always" as const,
              name: "Always allow (the agent keeps the rule)",
              optionId: "allow_agent_always",
              response: { decision: "allow" as const, reason: AGENT_ALLOW_ALWAYS_REASON },
            },
          ]
      : source.optionsPolicy === "session-always-allow"
        ? [
            {
              description: "Do not ask again for this tool in this session",
              kind: SESSION_ALLOW_PERMISSION_OPTION_KIND,
              name: SESSION_ALLOW_PERMISSION_OPTION_NAME,
              optionId: SESSION_ALLOW_PERMISSION_OPTION_ID,
              response: {
                decision: "allow" as const,
                reason: "Approved for this session",
              },
            },
          ]
        : source.toolName === "WebFetch" && permissionUpdates.length === 0
          ? []
          : [
              {
                description: "Do not ask again for matching requests in this project",
                kind: "allow_always" as const,
                name: "Always allow in this project",
                optionId: "allow_project",
                response: {
                  decision: "allow" as const,
                  permissionUpdates,
                  reason: "Approved for this project",
                },
              },
            ]),
    ...buildMcpSessionOption(source),
    ...buildBrowserSitePermissionOption(source),
    {
      kind: "deny",
      name: "Deny",
      optionId: "deny",
      response: {
        decision: "deny",
        reason: PERMISSION_DENIED_BY_USER_CONTENT,
      },
    },
  ];
}

/**
 * The artifact review pause (specs/review-feedback.md): Continue, or Don't continue. "Request
 * changes" is the free-text line, which the broker returns as `artifactReviewFeedback`. Never an
 * "always" option and never Full access.
 */
export const ARTIFACT_REVIEW_CONTINUE_NAME = "Continue";
export const ARTIFACT_REVIEW_STOP_NAME = "Don't continue";

function buildArtifactReviewOptions(): OrvletPermissionOption[] {
  return [
    {
      description: "The agent continues with the next step",
      kind: "allow_once",
      name: ARTIFACT_REVIEW_CONTINUE_NAME,
      optionId: "allow_once",
      response: { decision: "allow", reason: "Reviewed" },
    },
    {
      description: "The agent stops and waits for you",
      kind: "deny",
      name: ARTIFACT_REVIEW_STOP_NAME,
      optionId: "deny",
      response: { decision: "deny", reason: "Not approved" },
    },
  ];
}

/**
   * Tool permissions authorize the tool as a whole across invocations.
   */
export function buildSessionPermissionUpdates(toolName: string): PermissionUpdate[] {
  return [{ behavior: "allow", rules: [{ toolName }], type: "addRules" }];
}

/**
   * Normalizes legacy permission options to ensure consistent behavior across protocol versions.
   */
export function toLegacyPermissionOptionsPolicy(policy: unknown): "no-always-allow" | undefined {
  switch (policy) {
    case "no-always-allow":
    case "session-always-allow":
    case "timed-session-allow":
    case "reviewed-step":
    case "plugin-change":
    case "sandbox-escalation":
    case "account-action":
    case "agent-allow-always":
      return "no-always-allow";
    default:
      return undefined;
  }
}

function networkAccessHost(input: unknown): string | undefined {
  return stringField(asRecord(input), "host");
}

function defaultPermissionUpdates(source: PermissionOptionSource): PermissionUpdate[] {
  if (source.toolName === "WebFetch") {
    const url = stringField(asRecord(source.input), "url");
    const domainRule = url ? webFetchRuleSubjects(url)[0] : undefined;
    return domainRule
      ? [
          {
            behavior: "allow",
            rules: [{ toolName: source.toolName, ruleContent: domainRule }],
            type: "addRules",
          },
        ]
      : [];
  }

  const ruleContent = ruleContentFromPermissionInput(source.input);
  return [
    {
      behavior: "allow",
      rules: [
        {
          toolName: source.toolName,
          ...(ruleContent ? { ruleContent } : {}),
        },
      ],
      type: "addRules",
    },
  ];
}

function ruleContentFromPermissionInput(input: unknown): string | undefined {
  if (typeof input === "string" && input.trim().length > 0) {
    return input;
  }

  const record = asRecord(input);
  for (const key of PROJECT_RULE_INPUT_KEYS) {
    const value = stringField(record, key);
    if (value) {
      return value;
    }
  }

  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}
