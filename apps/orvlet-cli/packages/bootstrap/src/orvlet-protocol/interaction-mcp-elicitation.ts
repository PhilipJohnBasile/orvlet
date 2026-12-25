import { raceClientRequestWithV4Interaction } from "./interaction-response-race.js";
import {
  ACP_ELICITATION_TOOL_NAME,
  mcpElicitationFormSchema,
  mcpElicitationUrlSchema,
  validateMcpElicitationContent,
} from "@orvlet/shared/mcp-elicitation";
import { isValidSecretReference } from "@orvlet/shared/secret-providers";
import type {
  PermissionBrokerRequest,
  PermissionBrokerRequestOptions,
  PermissionBrokerResult,
} from "@orvlet/contracts";
import type { V4InteractionAnswer } from "../orvlet-protocol-v4/interaction-registry.js";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";

export async function requestMcpElicitation(
  context: OrvletProtocolAgentServerContext,
  request: PermissionBrokerRequest,
  options?: PermissionBrokerRequestOptions,
): Promise<PermissionBrokerResult> {
  const input = typeof request.input === "object" && request.input !== null ? (request.input as Record<string, unknown>) : {};
  const parsedForm = mcpElicitationFormSchema.safeParse(input.mcpElicitation);
  const parsedUrl = mcpElicitationUrlSchema.safeParse(input.mcpElicitationUrl);
  if (parsedForm.success === parsedUrl.success) {
    return { decision: "deny", reason: "Invalid MCP elicitation request", resolvedAt: new Date() };
  }
  const form = parsedForm.success ? parsedForm.data : undefined;
  const urlRequest = parsedUrl.success ? parsedUrl.data : undefined;
  const answer = await raceClientRequestWithV4Interaction<V4InteractionAnswer | undefined>(
    context,
    request.requestId,
    options?.signal,
    // v4 only: this waits until the form is answered (which aborts it) or the call ends.
    (signal) =>
      new Promise<undefined>((_resolve, reject) => {
        const fail = () => reject(signal.reason instanceof Error ? signal.reason : new Error("Cancelled"));
        if (signal.aborted) fail();
        else signal.addEventListener("abort", fail, { once: true });
      }),
    (v4Answer) => v4Answer,
    {
      sessionId: String(request.sessionId),
      kind: "other",
      // An external agent's live question must not be lost to an unreadable answer: refuse it at
      // admission instead of sending the agent a protocol cancellation (specs/external-agents.md).
      ...(request.toolName === ACP_ELICITATION_TOOL_NAME
        ? {
            accepts: (answer: V4InteractionAnswer) =>
              answer.action !== "accept" ||
              (form ? validateMcpElicitationContent(form.fields, answer.content ?? {}).ok &&
                (form.presentation !== "askUserQuestion" || form.fields.every((field) =>
                  field.kind !== "text" || typeof answer.content?.[field.name] === "string" &&
                    String(answer.content[field.name]).trim().length > 0)) : answer.content === undefined),
          }
        : {}),
    },
  );
  const resolvedAt = new Date();
  if (answer?.reviewerApproval || answer?.fullAccessGranted) {
    return { decision: "modify", modifiedInput: { action: "decline" }, resolvedAt };
  }
  if (answer?.action === "accept" && urlRequest) {
    return answer.content === undefined
      ? { decision: "modify", modifiedInput: { action: "accept" }, resolvedAt }
      : { decision: "modify", modifiedInput: { action: "cancel" }, resolvedAt };
  }
  if (answer?.action === "accept" && form) {
    if (form.presentation === "secretRequest" && answer.secretReferences !== undefined) {
      const fieldNames = new Set(form.fields.map((field) => field.name));
      const secretReferences: Record<string, string> = {};
      for (const [key, value] of Object.entries(answer.secretReferences)) {
        const trimmed = typeof value === "string" ? value.trim() : "";
        if (!fieldNames.has(key) || !isValidSecretReference(trimmed)) {
          return { decision: "modify", modifiedInput: { action: "cancel" }, resolvedAt };
        }
        secretReferences[key] = trimmed;
      }
      const refKeys = new Set(Object.keys(secretReferences));
      const rawContent = answer.content ?? {};
      for (const key of Object.keys(rawContent)) {
        if (refKeys.has(key)) {
          return { decision: "modify", modifiedInput: { action: "cancel" }, resolvedAt };
        }
      }
      const remainingFields = form.fields.filter((field) => !refKeys.has(field.name));
      const validation = validateMcpElicitationContent(remainingFields, rawContent);
      return validation.ok
        ? {
            decision: "modify",
            modifiedInput: {
              action: "accept",
              content: validation.content,
              ...(refKeys.size > 0 ? { secretReferences } : {}),
            },
            resolvedAt,
          }
        : { decision: "modify", modifiedInput: { action: "cancel" }, resolvedAt };
    }
    const validation = validateMcpElicitationContent(form.fields, answer.content ?? {});
    return validation.ok
      ? { decision: "modify", modifiedInput: { action: "accept", content: validation.content }, resolvedAt }
      : { decision: "modify", modifiedInput: { action: "cancel" }, resolvedAt };
  }
  return {
    decision: "modify",
    modifiedInput: { action: answer?.action === "cancel" ? "cancel" : "decline" },
    resolvedAt,
  };
}
