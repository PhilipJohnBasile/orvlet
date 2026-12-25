// Runtime permission requests → ACP `session/request_permission` (specs/acp.md, "Approvals").
// The ACP server never approves anything itself; an unknown, missing, late or cancelled answer is a
// deny, and Full access is never offered here.
import {
  ASK_USER_QUESTION_TOOL_NAME,
  CoreErrorType,
  createCoreError,
  type PermissionBrokerPort,
  type PermissionBrokerRequest,
  type PermissionBrokerRequestOptions,
  type PermissionBrokerResult,
} from "@orvlet/contracts";
import type { OrvletPermissionOption } from "@orvlet/shared";
import { MCP_ELICITATION_TOOL_NAME } from "@orvlet/shared/mcp-elicitation";
import {
  BROWSER_SITE_ALWAYS_OPTION_KIND,
  BROWSER_SITE_PERMISSION_OPTION_KIND,
  browserSitePermissionOptionOrigin,
  buildPermissionDeniedContent,
  buildProtocolPermissionOptions,
  buildSessionPermissionUpdates,
  EXTERNAL_DIRECTORY_TASK_OPTION_KIND,
  PERMISSION_DENIED_BY_USER_CONTENT,
  SESSION_ALLOW_PERMISSION_OPTION_KIND,
} from "../permission-options.js";
import { permissionResponseSchema, type AcpPermissionOption } from "./protocol.js";
import type { AcpSessionUpdates } from "./session-updates.js";
import { describeToolCall } from "./tool-presentation.js";

export const ASK_USER_QUESTION_UNSUPPORTED_REASON =
  "This editor cannot show clarification questions. Do not ask again: continue with your best judgment and state the assumptions you made.";

export type AcpClientRequest = (
  method: string,
  params: unknown,
  signal: AbortSignal,
) => Promise<{ result?: unknown; error?: { code: number; message: string } }>;

export interface AcpPermissionBrokerDeps {
  acpSessionId: string;
  workingDirectory: string;
  updates: AcpSessionUpdates;
  requestClient: AcpClientRequest;
  permissionTimeoutMs: () => Promise<number>;
  /** External origins accepted into the current turn; empty for ordinary user-origin turns. */
  getExternalContentSources?: () => readonly string[];
}

export function acpOptionKind(option: OrvletPermissionOption): AcpPermissionOption["kind"] {
  switch (option.kind) {
    case "allow_once":
      return "allow_once";
    case "deny":
      return "reject_once";
    default:
      return "allow_always";
  }
}

export function createAcpPermissionBroker(deps: AcpPermissionBrokerDeps): PermissionBrokerPort {
  return {
    async requestPermission(request, options) {
      if (request.toolName === ASK_USER_QUESTION_TOOL_NAME)
        return deny(ASK_USER_QUESTION_UNSUPPORTED_REASON);
      // MCP server form and URL requests (specs/mcp-elicitation.md) have no ACP rendering: declined.
      if (request.toolName === MCP_ELICITATION_TOOL_NAME)
        return deny("MCP elicitation requests can only be answered in the Orvlet app.");
      options?.signal?.throwIfAborted();
      const externalContentSources = [...(deps.getExternalContentSources?.() ?? [])];
      const allPermissionOptions = buildProtocolPermissionOptions({
        input: request.input,
        toolName: request.toolName,
        ...(request.suggestedPermissionUpdates
          ? { suggestedPermissionUpdates: request.suggestedPermissionUpdates }
          : {}),
        ...(request.optionsPolicy ? { optionsPolicy: request.optionsPolicy } : {}),
        ...(request.browserSiteOrigin ? { browserSiteOrigin: request.browserSiteOrigin } : {}),
        ...(request.origin ? { origin: request.origin } : {}),
      });
      // A program-supplied source can never create a reusable approval. Keep the ordinary ACP
      // choices unchanged when this turn contains no external content.
      const permissionOptions = externalContentSources.length
        ? allPermissionOptions.filter(
            (option) => option.kind === "allow_once" || option.kind === "deny",
          )
        : allPermissionOptions;
      const toolCallId = String(request.toolCallId);
      await deps.updates.ensureAnnounced(toolCallId, request.toolName, request.input);
      const presentation = describeToolCall(request.toolName, request.input, deps.workingDirectory);
      const timeoutMs = Math.min(
        await deps.permissionTimeoutMs(),
        options?.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : Number.POSITIVE_INFINITY,
      );
      return await askClient(deps, request, options, {
        timeoutMs,
        permissionOptions,
        params: {
          sessionId: deps.acpSessionId,
          toolCall: {
            toolCallId,
            title: presentation.title,
            kind: presentation.kind,
            status: "pending",
            content: deps.updates.announcedContent(toolCallId),
            locations: presentation.locations,
            rawInput: request.input,
          },
          options: permissionOptions.map((option) => ({
            optionId: option.optionId,
            name: option.name,
            kind: acpOptionKind(option),
          })),
          _meta: {
            ...(externalContentSources.length
              ? { "orvlet/externalContent": { sources: externalContentSources } }
              : {}),
            // What a program's permission callback needs (specs/sdk-embedding.md, "Permission callback").
            "orvlet/permission": permissionRequestMeta(request, permissionOptions),
          },
        },
      });
    },
  };
}

async function askClient(
  deps: AcpPermissionBrokerDeps,
  request: PermissionBrokerRequest,
  options: PermissionBrokerRequestOptions | undefined,
  ask: { timeoutMs: number; permissionOptions: OrvletPermissionOption[]; params: unknown },
): Promise<PermissionBrokerResult> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ask.timeoutMs);
  const onAbort = () => controller.abort();
  options?.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await deps.requestClient(
      "session/request_permission",
      ask.params,
      controller.signal,
    );
    if (options?.signal?.aborted) throw cancelled(request);
    if (timedOut)
      return deny(
        `No answer from the editor within ${Math.round(ask.timeoutMs / 1000)} seconds; the tool was not run.`,
      );
    if (response.error) return deny(PERMISSION_DENIED_BY_USER_CONTENT);
    const result = answerToResult(response.result, ask.permissionOptions, request);
    if (options?.claimResponse && !options.claimResponse())
      throw cancelled(request, "Permission response already settled");
    return result;
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onAbort);
  }
}

/** Option policies of asks that should be declined unless the person is sure (secrets, leaving the sandbox, account steps, plugins). */
const DECLINE_BY_DEFAULT_POLICIES = new Set(["secret-read", "sandbox-escalation", "account-action", "plugin-change"]);

/**
 * The request facts for a program's permission callback: the request id (stable across re-announced
 * transport ids), the tool and its input, the subagent that asked, the MCP server of an MCP tool,
 * the rules an "always" answer would store, and hints for the program's own prompt.
 */
export function permissionRequestMeta(
  request: PermissionBrokerRequest,
  permissionOptions: readonly OrvletPermissionOption[],
): Record<string, unknown> {
  const mcp = /^mcp__(.+?)__(.+)$/u.exec(request.toolName);
  return {
    requestId: request.requestId,
    toolName: request.toolName,
    reason: request.reason,
    ...(request.origin
      ? {
          subagent: {
            agentId: request.origin.agentId,
            agentType: request.origin.agentType,
            ...(request.origin.description ? { description: request.origin.description } : {}),
            childSessionId: String(request.origin.childSessionId),
          },
        }
      : {}),
    ...(mcp ? { mcpServer: mcp[1], mcpTool: mcp[2] } : {}),
    suggestedRules: request.suggestedPermissionUpdates ?? [],
    hints: {
      declineByDefault: request.riskLevel === "critical" || DECLINE_BY_DEFAULT_POLICIES.has(request.optionsPolicy ?? ""),
      allowAlways: permissionOptions.some((option) => acpOptionKind(option) === "allow_always"),
      editableInput: permissionOptions.some((option) => option.kind === "allow_once"),
    },
  };
}

/** Maps the client's answer with the same rules as the protocol server's permission answers. */
export function answerToResult(
  answer: unknown,
  permissionOptions: OrvletPermissionOption[],
  request: Pick<
    PermissionBrokerRequest,
    "toolName" | "browserSiteOrigin" | "origin" | "optionsPolicy" | "input"
  >,
): PermissionBrokerResult {
  const parsed = permissionResponseSchema.safeParse(answer);
  if (!parsed.success || parsed.data.outcome.outcome !== "selected")
    return deny(PERMISSION_DENIED_BY_USER_CONTENT);
  const optionId = parsed.data.outcome.optionId;
  const option = permissionOptions.find((candidate) => candidate.optionId === optionId);
  const message = parsed.data._meta?.["orvlet/message"]?.trim();
  if (!option || option.kind === "deny") {
    return deny(message ? `${buildPermissionDeniedContent()} The user said: ${message}` : buildPermissionDeniedContent());
  }
  // An edited input is accepted only with Allow once; the runtime checks the edited input again.
  const updatedInput = parsed.data._meta?.["orvlet/updatedInput"];
  if (updatedInput && option.kind === "allow_once") {
    return { decision: "modify", modifiedInput: updatedInput, reason: "Approved once with an edited input", resolvedAt: new Date() };
  }
  if (option.kind === SESSION_ALLOW_PERMISSION_OPTION_KIND)
    return {
      ...option.response,
      sessionPermissionUpdates: buildSessionPermissionUpdates(request.toolName),
      resolvedAt: new Date(),
    };
  // "Allow <folder> for this task": in-memory grants only (specs/tool-approvals.md).
  if (option.kind === EXTERNAL_DIRECTORY_TASK_OPTION_KIND) {
    const { permissionUpdates, ...response } = option.response;
    return permissionUpdates?.length
      ? { ...response, sessionPermissionUpdates: permissionUpdates, resolvedAt: new Date() }
      : { decision: "allow", reason: "Approved once", resolvedAt: new Date() };
  }
  if (option.kind === BROWSER_SITE_ALWAYS_OPTION_KIND) {
    const origin = browserSitePermissionOptionOrigin({
      toolName: request.toolName,
      input: request.input,
      ...(request.optionsPolicy ? { optionsPolicy: request.optionsPolicy } : {}),
      ...(request.browserSiteOrigin ? { browserSiteOrigin: request.browserSiteOrigin } : {}),
      ...(request.origin ? { origin: request.origin } : {}),
    });
    return origin
      ? { ...option.response, browserSiteAlwaysAllow: { origin }, resolvedAt: new Date() }
      : { decision: "allow", reason: "Approved once", resolvedAt: new Date() };
  }
  if (option.kind === BROWSER_SITE_PERMISSION_OPTION_KIND) {
    const origin = browserSitePermissionOptionOrigin({
      toolName: request.toolName,
      input: request.input,
      ...(request.optionsPolicy ? { optionsPolicy: request.optionsPolicy } : {}),
      ...(request.browserSiteOrigin ? { browserSiteOrigin: request.browserSiteOrigin } : {}),
      ...(request.origin ? { origin: request.origin } : {}),
    });
    return origin
      ? { ...option.response, sessionBrowserSiteGrant: { origin }, resolvedAt: new Date() }
      : { decision: "allow", reason: "Approved once", resolvedAt: new Date() };
  }
  return { ...option.response, resolvedAt: new Date() };
}

function deny(reason: string): PermissionBrokerResult {
  return { decision: "deny", reason, resolvedAt: new Date() };
}

function cancelled(request: PermissionBrokerRequest, message = "Permission request cancelled") {
  return createCoreError(CoreErrorType.ToolCancelled, message, {
    context: {
      requestId: request.requestId,
      toolCallId: request.toolCallId,
      toolName: request.toolName,
    },
    recoverable: true,
  });
}
