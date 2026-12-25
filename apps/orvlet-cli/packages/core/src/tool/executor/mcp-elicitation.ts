// MCP elicitation asks (specs/mcp-elicitation.md): a server's form or URL request during one of its
// tool calls is asked through the same broker as approvals, in the task that made the call. It never
// consults permission rules, modes, hooks or the approval reviewer; only an explicit user action
// counts as accept.

import {
  traceContextToLogContext,
  type McpElicitationRequest,
  type McpElicitationResult,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
  type TraceContext,
} from "@orvlet/contracts";
import {
  buildMcpElicitationForm,
  MCP_ELICITATION_TOOL_NAME,
  mcpElicitationUrlSchema,
  validateMcpElicitationContent,
  type McpElicitationForm,
  type McpElicitationUrl,
} from "@orvlet/shared/mcp-elicitation";
import { isValidSecretReference } from "@orvlet/shared/secret-providers";
import type { ExecutableToolCall } from "../types.js";
import { emitPermissionRequested, emitPermissionResolved } from "./events.js";
import { runElicitationResultHooks } from "./hook-flow.js";
import type { ToolExecutorDeps } from "./types.js";

export const MCP_ELICITATION_RULE_ID = "mcp.elicitation";

/** The broker input of an elicitation ask; the projection and the broker read it back. */
export type McpElicitationAskInput =
  | { mcpElicitation: McpElicitationForm; mcpElicitationUrl?: never }
  | { mcpElicitationUrl: McpElicitationUrl; mcpElicitation?: never };

export function readMcpElicitationAnswer(
  form: McpElicitationForm,
  result: PermissionBrokerResult,
): McpElicitationResult {
  if (result.decision !== "modify" || result.reviewerApproval !== undefined)
    return { action: "decline" };
  const answer = result.modifiedInput;
  if (typeof answer !== "object" || answer === null) return { action: "decline" };
  const action = (answer as { action?: unknown }).action;
  if (action === "cancel") return { action: "cancel" };
  if (action !== "accept") return { action: "decline" };
  if (form.presentation === "secretRequest") {
    const rawRefs = (answer as { secretReferences?: unknown }).secretReferences;
    if (rawRefs !== undefined) {
      if (typeof rawRefs !== "object" || rawRefs === null || Array.isArray(rawRefs)) {
        return { action: "cancel" };
      }
      const fieldNames = new Set(form.fields.map((field) => field.name));
      const secretReferences: Record<string, string> = {};
      for (const [key, value] of Object.entries(rawRefs as Record<string, unknown>)) {
        if (!fieldNames.has(key) || typeof value !== "string") return { action: "cancel" };
        const trimmed = value.trim();
        if (!isValidSecretReference(trimmed)) return { action: "cancel" };
        secretReferences[key] = trimmed;
      }
      const refKeys = new Set(Object.keys(secretReferences));
      const rawContent = (answer as { content?: unknown }).content ?? {};
      if (typeof rawContent !== "object" || rawContent === null || Array.isArray(rawContent)) {
        return { action: "cancel" };
      }
      for (const key of Object.keys(rawContent as Record<string, unknown>)) {
        if (refKeys.has(key)) return { action: "cancel" };
      }
      const remainingFields = form.fields.filter((field) => !refKeys.has(field.name));
      const validation = validateMcpElicitationContent(remainingFields, rawContent);
      if (!validation.ok) return { action: "cancel" };
      return {
        action: "accept",
        content: validation.content,
        ...(refKeys.size > 0 ? { secretReferences } : {}),
      };
    }
  }
  const validation = validateMcpElicitationContent(
    form.fields,
    (answer as { content?: unknown }).content,
  );
  // An invalid answer is never sent; the server hears "cancel".
  return validation.ok ? { action: "accept", content: validation.content } : { action: "cancel" };
}

export function readMcpElicitationUrlAnswer(result: PermissionBrokerResult): McpElicitationResult {
  if (result.decision !== "modify" || result.reviewerApproval !== undefined)
    return { action: "decline" };
  const answer = result.modifiedInput;
  if (typeof answer !== "object" || answer === null) return { action: "decline" };
  if (
    (answer as { reviewerApproval?: unknown }).reviewerApproval ||
    (answer as { fullAccessGranted?: unknown }).fullAccessGranted
  ) {
    return { action: "decline" };
  }
  const action = (answer as { action?: unknown }).action;
  if (action === "cancel") return { action: "cancel" };
  if (action !== "accept") return { action: "decline" };
  return (answer as { content?: unknown }).content === undefined
    ? { action: "accept" }
    : { action: "cancel" };
}

export function createMcpElicitationHandler(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  traceContext: TraceContext,
): (request: McpElicitationRequest) => Promise<McpElicitationResult> {
  return async (request) => {
    const urlRequest = request.mode === "url";
    const form = urlRequest
      ? undefined
      : buildMcpElicitationForm({
          serverName: request.serverName,
          message: request.message,
          requestedSchema: request.requestedSchema,
          ...(request.deadlineAt !== undefined ? { expiresAt: request.deadlineAt } : {}),
          ...(request.presentation ? { presentation: request.presentation } : {}),
          ...(request.signInUrl ? { signInUrl: request.signInUrl } : {}),
          ...(request.delivery ? { delivery: request.delivery } : {}),
          ...(request.secretFieldOverrides ? { secretFieldOverrides: request.secretFieldOverrides } : {}),
        });
    const url = urlRequest
      ? mcpElicitationUrlSchema.parse({
          serverName: request.serverName,
          message: request.message,
          url: request.url,
          ...(request.deadlineAt !== undefined ? { expiresAt: request.deadlineAt } : {}),
        })
      : undefined;
    const requestId = `elicit_${crypto.randomUUID()}`;
    const askCall: ExecutableToolCall = { ...toolCall, name: MCP_ELICITATION_TOOL_NAME };
    const input: McpElicitationAskInput = url
      ? { mcpElicitationUrl: url }
      : { mcpElicitation: form! };
    const serverName = url?.serverName ?? form!.serverName;
    const reason = url
      ? `The MCP server "${serverName}" asks you to open a link.`
      : `The MCP server "${serverName}" asks for information.`;
    await emitPermissionRequested(
      deps,
      askCall,
      input,
      requestId,
      "medium",
      reason,
      [],
      traceContext,
    );
    let answer: McpElicitationResult = { action: "cancel" };
    try {
      const result = await deps.permissionBroker.requestPermission(
        {
          input,
          mode: deps.getMode(),
          reason,
          requestId,
          requestedAt: new Date(),
          riskLevel: "medium",
          ruleId: MCP_ELICITATION_RULE_ID,
          sessionId: deps.sessionId,
          toolCallId: toolCall.id as PermissionBrokerRequest["toolCallId"],
          toolName: MCP_ELICITATION_TOOL_NAME,
          traceId: traceContext.traceId,
          turnId: traceContext.turnId ?? deps.turnId,
        },
        // No permission timeout: the MCP call's own deadline and the task's stop end the ask.
        { signal: request.signal },
      );
      // The call ended while the request was open: no late response is sent.
      answer = request.signal.aborted
        ? { action: "cancel" }
        : url
          ? readMcpElicitationUrlAnswer(result)
          : readMcpElicitationAnswer(form!, result);
    } catch (error) {
      answer = { action: "cancel" };
      deps.logger?.info("MCP elicitation ended without an answer", {
        ...traceContextToLogContext(traceContext),
        event: "mcp.elicitation.ask",
        module: "core.tool.executor",
        status: "failed",
        mcpServerName: serverName,
        mode: url ? "url" : "form",
        error: request.signal.aborted
          ? "cancelled"
          : url
            ? "request failed"
            : error instanceof Error
              ? error.message
              : String(error),
      });
    }
    // Hooks only observe the outcome; a slow hook never delays the answer to the server.
    void runElicitationResultHooks(deps, {
      serverName,
      action: answer.action,
      mode: url ? "url" : "form",
      traceContext,
    });
    // The resolved event carries the action only, never the entered values.
    await emitPermissionResolved(
      deps,
      askCall,
      requestId,
      {
        decision: answer.action === "accept" ? "allow" : "deny",
        reason: url
          ? answer.action === "accept"
            ? "Link opened"
            : answer.action === "decline"
              ? "Link declined"
              : "Link cancelled"
          : answer.action === "accept"
            ? "Form submitted"
            : answer.action === "decline"
              ? "Form declined"
              : "Form cancelled",
        resolvedAt: new Date(),
      },
      traceContext,
    ).catch(() => undefined);
    return answer;
  };
}
