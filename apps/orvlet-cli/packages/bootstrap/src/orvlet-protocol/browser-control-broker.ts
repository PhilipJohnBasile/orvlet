import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { BrowserControlPort, TraceContext } from "@orvlet/contracts";
import {
  orvletBrowserExecuteResultSchema,
  orvletBrowserListResultSchema,
  orvletProtocolMethods,
} from "@orvlet/shared";
import {
  protocolTraceFromTraceContext,
  requireSession,
  type OrvletProtocolAgentServerContext,
  type OrvletProtocolClientRequestOptions,
} from "./server-types.js";

const browserScopeDiagnosticSalt =
  process.env.ORVLET_BROWSER_SCOPE_DIAGNOSTIC_KEY ?? randomBytes(32);

function browserScopeFingerprint(value: string | undefined): string | null {
  if (value === undefined) return null;
  return createHmac("sha256", browserScopeDiagnosticSalt).update(value).digest("hex").slice(0, 16);
}

function logBrowserScopeDiagnostic(
  context: OrvletProtocolAgentServerContext,
  operation: string,
  requestContext: ReturnType<typeof buildBrowserRequestContext>,
): void {
  if (process.env.ORVLET_BROWSER_SCOPE_DIAGNOSTICS !== "1") return;
  context.logger?.debug("Browser control port owner scope forwarded", {
    event: "browser.scope_diagnostic.protocol_port",
    operation,
    session: browserScopeFingerprint(requestContext.sessionId),
    turn: browserScopeFingerprint(requestContext.turnId),
    workspaceIdentity: browserScopeFingerprint(requestContext.workspaceIdentity),
    workspacePath: browserScopeFingerprint(requestContext.workspacePath),
    workspaceKey: browserScopeFingerprint(requestContext.workspaceKey),
    remoteSession: browserScopeFingerprint(requestContext.remoteSessionId),
    hasWorkspaceIdentity: Boolean(requestContext.workspaceIdentity),
    hasRemoteSession: Boolean(requestContext.remoteSessionId),
    clientMode: requestContext.clientMode,
  });
}

/**
 * ProtocolBrowserControlBroker — the agent-side implementation of BrowserControlPort.
 *
 * Each call to browser-client's agent.browsers.* turns one BrowserCommand into an
 * Orvlet Protocol interaction/browserExecute request, implemented by the app (host→main WebContentsView/CDP),
 * returning results, along with the permission broker and the injection (server-operations of createWorkspaceOrvletApp options).
 */
export function createProtocolBrowserControlBroker(
  context: OrvletProtocolAgentServerContext,
): BrowserControlPort {
  const connectionsBySession = new Map<
    string,
    Map<string, { browserId: string; browserGeneration: number }>
  >();

  const rememberConnection = (sessionId: string, browserId: string, browserGeneration: number) => {
    const connections = connectionsBySession.get(sessionId) ?? new Map();
    connections.set(`${browserId}\u0000${browserGeneration}`, { browserId, browserGeneration });
    connectionsBySession.set(sessionId, connections);
  };

  const sendLifecycle = async (
    sessionId: string,
    turnId: string | undefined,
    command: { method: "turnEnded"; turnId?: string } | { method: "closeSession" },
  ): Promise<void> => {
    const connections = [...(connectionsBySession.get(sessionId)?.values() ?? [])];
    await Promise.allSettled(
      connections.map(({ browserId, browserGeneration }) =>
        context.requestClient(
          orvletProtocolMethods.interactionBrowserExecute,
          {
            ...buildBrowserRequestContext(context, { sessionId, turnId }),
            browserId,
            browserGeneration,
            command,
          },
          orvletBrowserExecuteResultSchema,
        ),
      ),
    );
  };

  return {
    async list({ sessionId, turnId, traceContext, signal }) {
      const requestContext = buildBrowserRequestContext(context, { sessionId, turnId, traceContext });
      logBrowserScopeDiagnostic(context, "list", requestContext);
      const result = await context.requestClient(
        orvletProtocolMethods.interactionBrowserList,
        requestContext,
        orvletBrowserListResultSchema,
        buildRequestOptions(traceContext, signal),
      );
      return result.browsers;
    },

    async execute({
      browserId,
      browserGeneration,
      sessionId,
      turnId,
      command,
      accountActionApproval,
      traceContext,
      signal,
    }) {
      rememberConnection(sessionId, browserId, browserGeneration);
      const requestContext = buildBrowserRequestContext(context, {
        sessionId,
        turnId,
        traceContext,
      });
      logBrowserScopeDiagnostic(context, command.method, requestContext);
      const cancelBackendRequest = () => {
        // Only cancelled agent Side of requestClient will give host/main of CDP The action continues to be carried out.
        // Use the same here backend/generation Sending inside cancelRequest, main Again to the original requestId interrupted waiter;
        // The following action cannot prove no side effects manager return uncertain and mark.
        void context
          .requestClient(
            orvletProtocolMethods.interactionBrowserExecute,
            {
              ...buildBrowserRequestContext(context, { sessionId, turnId, traceContext }),
              browserId,
              browserGeneration,
              command: { method: "cancelRequest", requestId: requestContext.requestId },
            },
            orvletBrowserExecuteResultSchema,
            buildRequestOptions(traceContext, undefined),
          )
          .catch(() => undefined);
      };
      if (signal?.aborted) cancelBackendRequest();
      else signal?.addEventListener("abort", cancelBackendRequest, { once: true });
      try {
        return await context.requestClient(
          orvletProtocolMethods.interactionBrowserExecute,
          {
            ...requestContext,
            browserId,
            browserGeneration,
            command,
            // Only the trusted broker sets it, after the user allowed a held account step.
            ...(accountActionApproval ? { accountActionApproval } : {}),
          },
          orvletBrowserExecuteResultSchema,
          buildRequestOptions(traceContext, signal),
        );
      } finally {
        signal?.removeEventListener("abort", cancelBackendRequest);
      }
    },

    async turnEnded({ sessionId, turnId }) {
      await sendLifecycle(sessionId, turnId, { method: "turnEnded", turnId });
    },

    async closeSession({ sessionId, turnId }) {
      await sendLifecycle(sessionId, turnId, { method: "closeSession" });
      connectionsBySession.delete(sessionId);
    },
  };
}

function buildBrowserRequestContext(
  context: OrvletProtocolAgentServerContext,
  input: {
    sessionId: string;
    turnId?: string;
    traceContext?: TraceContext;
  },
) {
  const record = requireSession(context, input.sessionId);
  const workspaceIdentity = record.workspace.workspaceIdentity?.trim() || undefined;
  const remoteSessionId = record.workspace.remoteSessionId?.trim() || undefined;
  const workspacePath = record.workspace.workspacePath;

  return {
    requestId: randomUUID(),
    sessionId: input.sessionId,
    ...((input.turnId ?? input.traceContext?.turnId)
      ? { turnId: String(input.turnId ?? input.traceContext?.turnId) }
      : {}),
    // workspacePath may be different remote workspace The same, the isolation key It must be used priority
    // workspaceIdentity, avoid browser backend/tab ownership Cross workspace threads.
    workspaceKey: workspaceIdentity ?? workspacePath,
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
    clientMode: record.deliveryKind ?? "desktop-continuous",
    sessionContext: "live" as const,
  };
}

function buildRequestOptions(
  traceContext: TraceContext | undefined,
  signal: AbortSignal | undefined,
): OrvletProtocolClientRequestOptions {
  return {
    ...(signal ? { signal } : {}),
    ...(traceContext ? { trace: protocolTraceFromTraceContext(traceContext) } : {}),
  };
}
