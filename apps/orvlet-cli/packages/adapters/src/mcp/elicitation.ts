// MCP elicitation routing (specs/mcp-elicitation.md): an `elicitation/create` request goes to the
// task whose tool call on that server is in flight, and only when that task is unambiguous. The
// The request lives only as long as that call: when the call ends (result, error, timeout, cancel)
// it is cancelled and no late user response is sent.
import type {
  Logger,
  McpElicitationHandler,
  McpElicitationRequest,
  McpElicitationResult,
} from "@orvlet/contracts";
import {
  buildMcpElicitationUrl,
  McpElicitationSchemaError,
  parseMcpElicitationSchema,
  validateMcpElicitationContent,
  type McpElicitationUrl,
} from "@orvlet/shared/mcp-elicitation";

/** Elicitations one tool call may have open at the same time; more are declined. */
export const MCP_ELICITATION_MAX_OPEN_PER_CALL = 1;

interface InFlightCall {
  handler: McpElicitationHandler;
  sequence: number;
  taskKey: string;
  /** Aborted when the call ends; every elicitation from the call listens to it. */
  ended: AbortController;
  /** When the call's own deadline passes (epoch ms). */
  deadlineAt?: number;
  openRequests: number;
}

export interface RoutedElicitation {
  call: InFlightCall;
}

export class McpElicitationRouter {
  private readonly callsByServer = new Map<string, Map<symbol, InFlightCall>>();
  private sequence = 0;

  /** Registers a call; the returned function ends it (cancelling its open requests) when it settles. */
  track(
    serverName: string,
    taskKey: string,
    handler: McpElicitationHandler,
    deadlineAt?: number,
  ): () => void {
    const token = Symbol(serverName);
    let calls = this.callsByServer.get(serverName);
    if (!calls) {
      calls = new Map();
      this.callsByServer.set(serverName, calls);
    }
    const ended = new AbortController();
    calls.set(token, {
      handler,
      sequence: ++this.sequence,
      taskKey,
      ended,
      openRequests: 0,
      ...(deadlineAt !== undefined ? { deadlineAt } : {}),
    });
    return () => {
      ended.abort(new Error("The tool call that asked for this elicitation ended."));
      const current = this.callsByServer.get(serverName);
      current?.delete(token);
      if (current?.size === 0) this.callsByServer.delete(serverName);
    };
  }

  /** The newest call of the one task with calls in flight on the server, else undefined. */
  route(serverName: string): RoutedElicitation | undefined {
    const calls = [...(this.callsByServer.get(serverName)?.values() ?? [])];
    if (calls.length === 0) return undefined;
    const taskKeys = new Set(calls.map((call) => call.taskKey));
    if (taskKeys.size !== 1) return undefined;
    const call = calls.sort((left, right) => right.sequence - left.sequence)[0];
    return call ? { call } : undefined;
  }
}

export interface ElicitationCreateParams {
  mode?: string;
  message?: unknown;
  requestedSchema?: unknown;
  url?: unknown;
  elicitationId?: unknown;
}

/**
 * Answers one `elicitation/create` request. Unsupported payloads throw (the SDK sends the server an
 * error); an unroutable request, or one more than a call may have open, is declined; a request
 * whose call ended is cancelled; accepted form answers are re-validated before they leave.
 */
export async function answerMcpElicitation(input: {
  serverName: string;
  params: ElicitationCreateParams;
  router: McpElicitationRouter;
  signal: AbortSignal;
  logger?: Logger;
}): Promise<McpElicitationResult> {
  const { serverName, params, router, logger } = input;
  const mode = params.mode ?? "form";
  if (mode !== "form" && mode !== "url")
    throw new McpElicitationSchemaError("mode must be form or url");
  const fields = mode === "form" ? parseMcpElicitationSchema(params.requestedSchema) : undefined;
  const urlPayload: McpElicitationUrl | undefined =
    mode === "url"
      ? buildMcpElicitationUrl({
          serverName,
          message: params.message,
          url: params.url,
          elicitationId: params.elicitationId,
        })
      : undefined;
  const routed = router.route(serverName);
  const logBase = {
    event: "mcp.elicitation",
    ...(fields ? { fieldCount: fields.length } : {}),
    ...(urlPayload ? { host: new URL(urlPayload.url).host, mode } : { mode }),
    mcpServerName: serverName,
    module: "adapters.mcp",
  };
  if (!routed) {
    logger?.info("MCP elicitation declined: no single task is waiting on this server", {
      ...logBase,
      action: "decline",
      status: "completed",
    });
    return { action: "decline" };
  }
  const { call } = routed;
  if (call.ended.signal.aborted) return { action: "cancel" };
  if (call.openRequests >= MCP_ELICITATION_MAX_OPEN_PER_CALL) {
    logger?.info("MCP elicitation declined: the call already has a request open", {
      ...logBase,
      action: "decline",
      status: "completed",
    });
    return { action: "decline" };
  }
  // The request ends with the server's request or with the call, whichever comes first.
  const signal = AbortSignal.any([input.signal, call.ended.signal]);
  call.openRequests += 1;
  let result: McpElicitationResult;
  try {
    const request: McpElicitationRequest =
      mode === "form"
        ? {
            mode,
            serverName,
            message: typeof params.message === "string" ? params.message : "",
            requestedSchema: params.requestedSchema,
            signal,
            ...(call.deadlineAt !== undefined ? { deadlineAt: call.deadlineAt } : {}),
          }
        : {
            mode,
            serverName,
            message: urlPayload!.message,
            url: urlPayload!.url,
            elicitationId: params.elicitationId as string,
            signal,
            ...(call.deadlineAt !== undefined ? { deadlineAt: call.deadlineAt } : {}),
          };
    result = await call.handler(request);
  } catch {
    result = { action: "cancel" };
  } finally {
    call.openRequests -= 1;
  }
  if (signal.aborted) {
    // The call ended (or the server withdrew the request) while it was open: never send a late
    // response.
    logger?.info("MCP elicitation cancelled: its tool call ended", {
      ...logBase,
      action: "cancel",
      status: "completed",
    });
    return { action: "cancel" };
  }
  if (result.action !== "accept") {
    logger?.info("MCP elicitation answered", {
      ...logBase,
      action: result.action,
      status: "completed",
    });
    return { action: result.action };
  }
  if (mode === "url") {
    if (result.content !== undefined) {
      logger?.warn("MCP URL elicitation answer included unexpected content; cancelled", {
        ...logBase,
        action: "cancel",
        status: "failed",
      });
      return { action: "cancel" };
    }
    logger?.info("MCP elicitation answered", { ...logBase, action: "accept", status: "completed" });
    return { action: "accept" };
  }
  const validation = validateMcpElicitationContent(fields ?? [], result.content);
  if (!validation.ok) {
    // Never send content that does not match the server's schema.
    logger?.warn("MCP elicitation answer did not match the schema; cancelled", {
      ...logBase,
      action: "cancel",
      invalidFields: Object.keys(validation.errors),
      status: "failed",
    });
    return { action: "cancel" };
  }
  logger?.info("MCP elicitation answered", { ...logBase, action: "accept", status: "completed" });
  return { action: "accept", content: validation.content };
}
