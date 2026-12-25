/**
 * ACP v1 `elicitation/create` handling for one running prompt (specs/external-agents.md, row
 * 3105). The adapter validates the wire shape and waits for the user; the runtime owns the form,
 * the interaction and the answer. Pure apart from the pending-key set.
 */
import type {
  ExternalAgentElicitationAnswer,
  ExternalAgentElicitationRequest,
  ExternalAgentTurnHandlers,
} from "@orvlet/contracts";
import { buildMcpElicitationForm, buildMcpElicitationUrl } from "@orvlet/shared/mcp-elicitation";
import { ACP_SCHEMA_VERSION_V135, buildAcpV135ElicitationResponse } from "./acp-v135.js";
import { asRecord } from "./acp-wire.js";
import { JsonRpcResponseError } from "./json-rpc-peer.js";

export interface AgentElicitationInput {
  params: unknown;
  presentation?: "askUserQuestion";
  /** Orvlet's verified bound agent title; never sourced from untrusted wire text. */
  requesterLabel?: string;
  /** True when the peer negotiated ACP v1.35 structured elicitation envelopes. */
  includeV135Envelope?: boolean;
  correlation: { connectionId: string; rpcId: string | number };
  active:
    | {
        sessionId: string;
        signal: AbortSignal;
        requestElicitation: ExternalAgentTurnHandlers["requestElicitation"];
      }
    | undefined;
  open: Set<string>;
}

export async function answerAgentElicitation(
  input: AgentElicitationInput,
): Promise<Record<string, unknown>> {
  const record = asRecord(input.params);
  const active = input.active;
  if (!active || active.signal.aborted) {
    throw new JsonRpcResponseError(-32602, "Elicitation does not belong to a running prompt.");
  }
  if (record.requestId !== undefined) {
    throw new JsonRpcResponseError(-32602, "Elicitation request scope is not supported.");
  }
  if (record.sessionId !== active.sessionId) {
    throw new JsonRpcResponseError(-32602, "Elicitation does not belong to the running session.");
  }
  if (record.toolCallId != null && (typeof record.toolCallId !== "string" || !record.toolCallId || record.toolCallId.length > 256)) {
    throw new JsonRpcResponseError(-32602, "Invalid elicitation tool call ID.");
  }
  const correlation = { ...input.correlation, sessionId: active.sessionId,
    ...(typeof record.toolCallId === "string" ? { toolCallId: record.toolCallId } : {}) };
  const mode = record.mode;
  if (mode !== "form" && mode !== "url") {
    throw new JsonRpcResponseError(-32602, "Unsupported elicitation mode.");
  }
  if (typeof record.message !== "string") {
    throw new JsonRpcResponseError(-32602, "Elicitation message must be text.");
  }
  if (
    mode === "form" &&
    (typeof record.requestedSchema !== "object" || record.requestedSchema === null)
  ) {
    throw new JsonRpcResponseError(-32602, "Form elicitation needs a requested schema.");
  }
  if (
    mode === "url" &&
    (typeof record.url !== "string" || typeof record.elicitationId !== "string" || !record.elicitationId)
  ) {
    throw new JsonRpcResponseError(-32602, "URL elicitation needs a URL and an elicitation id.");
  }
  const elicitationId =
    mode === "url" ? String(record.elicitationId) : String(active.sessionId);
  const request: ExternalAgentElicitationRequest =
    mode === "form"
      ? {
          mode,
          correlation,
          elicitationId,
          message: record.message,
          requestedSchema: record.requestedSchema,
          ...(input.presentation ? { presentation: input.presentation } : {}),
        }
      : {
          mode,
          correlation,
          elicitationId,
          message: record.message,
          url: String(record.url),
        };
  try {
    if (request.mode === "form") buildMcpElicitationForm({ serverName: "Agent", message: request.message, requestedSchema: request.requestedSchema });
    else buildMcpElicitationUrl({ serverName: "Agent", message: request.message, url: request.url, elicitationId: request.elicitationId });
  } catch {
    throw new JsonRpcResponseError(-32602, "Unsupported elicitation payload.");
  }
  const requestMeta = asRecord(record._meta);
  const claimedRequesterLabel =
    typeof record.requesterLabel === "string"
      ? record.requesterLabel
      : typeof requestMeta.requesterLabel === "string"
        ? requestMeta.requesterLabel
        : undefined;
  const includeV135Envelope =
    input.presentation !== "askUserQuestion" &&
    (input.includeV135Envelope === true || requestMeta.acpSchemaVersion === ACP_SCHEMA_VERSION_V135);
  const key = `${active.sessionId}\u0000${typeof correlation.rpcId}:${correlation.rpcId}`;
  if (input.open.has(key)) {
    throw new JsonRpcResponseError(-32602, "This elicitation is already open.");
  }
  input.open.add(key);
  try {
    const answer = await waitForAnswer(active.requestElicitation, request, active.signal);
    const effectiveAction = answer.action === "accept" && active.signal.aborted ? "cancel" : answer.action;
    const rawRequestId = String(correlation.rpcId).trim() || elicitationId;
    let validated: ReturnType<typeof buildAcpV135ElicitationResponse>;
    try {
      validated = buildAcpV135ElicitationResponse({
        requestId: rawRequestId,
        action: effectiveAction,
        mode,
        ...(input.requesterLabel ? { boundAgentTitle: input.requesterLabel } : {}),
        ...(claimedRequesterLabel !== undefined ? { claimedRequesterLabel } : {}),
        ...(answer.action === "accept" && !active.signal.aborted && mode === "form" ? { content: answer.content } : {}),
      });
    } catch {
      // Fail closed if the constructed response violates ACP v1.35 bounds (e.g., oversized keys).
      validated = buildAcpV135ElicitationResponse({
        requestId: rawRequestId.slice(0, 256) || "elicitation",
        action: "cancel",
        mode,
        ...(input.requesterLabel ? { boundAgentTitle: input.requesterLabel } : {}),
        ...(claimedRequesterLabel !== undefined ? { claimedRequesterLabel } : {}),
      });
    }
    const v135Meta = includeV135Envelope
      ? { _meta: { acpSchemaVersion: ACP_SCHEMA_VERSION_V135, elicitationResponse: validated } }
      : {};
    // URL mode accepts consent only; its content is not meaningful and is never sent.
    if (validated.action === "accept") {
      return mode === "url"
        ? { action: "accept", ...v135Meta }
        : { action: "accept", content: validated.values ?? {}, ...v135Meta };
    }
    return { action: validated.action, ...v135Meta };
  } finally {
    input.open.delete(key);
  }
}

function waitForAnswer(
  handler: ExternalAgentTurnHandlers["requestElicitation"],
  request: ExternalAgentElicitationRequest,
  signal: AbortSignal,
): Promise<ExternalAgentElicitationAnswer> {
  if (!handler) return Promise.reject(new JsonRpcResponseError(-32602, "No elicitation handler is installed."));
  if (signal.aborted) return Promise.resolve({ action: "cancel" });
  return new Promise<ExternalAgentElicitationAnswer>((resolve) => {
    let settled = false;
    const finish = (answer: ExternalAgentElicitationAnswer) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(answer);
    };
    const onAbort = () => finish({ action: "cancel" });
    signal.addEventListener("abort", onAbort, { once: true });
    handler(request, signal).then(finish, () => finish({ action: "cancel" }));
  });
}
