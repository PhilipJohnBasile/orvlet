import { SdkError, SdkErrorCode, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { appleDataOfflineRefusal } from "@orvlet/shared";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import { loadEffectiveRestrictedProfile } from "@orvlet/shared/managed-requirements-node";
import { restrictedProfileMcpRefusal } from "@orvlet/shared/restricted-profile";
import type {
  McpCallToolRequest,
  McpContentBlock,
  McpServerConfig,
  McpToolCallResult,
} from "@orvlet/contracts";
import { isMcpToolExposed } from "./descriptor.js";
import { classifyInteractiveAuthorizationTrigger } from "./oauth-errors.js";
import { sameMcpServerConfig } from "./pool-key.js";
import {
  McpTimeoutError,
  createMcpDeadline,
  remainingMcpDeadlineMs,
  waitWithinMcpDeadline,
} from "./timeout.js";
import type { McpClient, McpServerRecord } from "./adapter-types.js";
import { DEFAULT_MCP_TIMEOUT_MS, MCP_MRTR_MAX_ROUNDS } from "./adapter-policy.js";
import { mcpRequestMeta, isRecord } from "./adapter-values.js";
import { followMcpTask, mcpTaskHandle } from "./task-session.js";
import { McpAdapterConnection } from "./adapter-connection.js";
import {
  createMcpToolCallProgressBudget,
  parseMcpToolProgress,
  remainingMcpTotalMs,
  type McpToolCallProgressBudget,
} from "./tool-progress.js";
import {
  MCP_RECONNECT_WAIT_MS,
  isRetryableCallError,
  shouldRetainCatalogOnFailure,
  type InternalMcpCallToolOptions,
} from "./transport-errors.js";

export type { InternalMcpCallToolOptions };

export abstract class McpAdapterTools extends McpAdapterConnection {
  override async callTool(
    request: McpCallToolRequest,
    options: InternalMcpCallToolOptions = {},
  ): Promise<McpToolCallResult> {
    // Work offline (specs/offline-mode.md): the Apple data helper's network tools are refused here,
    // where every call ends up (agent tools, the inspector, MCP Apps, pooled or not).
    const config = this.records.get(request.serverName)?.config;
    if (config && !isMcpToolExposed(request.toolName, config)) {
      throw new Error(
        `MCP tool ${request.serverName}/${request.toolName} is not exposed: the server's enabledTools/disabledTools settings hide it`,
      );
    }
    const refusal = appleDataOfflineRefusal(
      {
        serverName: request.serverName,
        command: config?.type === "stdio" ? config.command : undefined,
      },
      request.toolName,
      currentOfflineModeState()?.isOffline() === true,
    );
    if (refusal) throw new Error(refusal);
    // Restricted profile (specs/restricted-profile.md): a server without a connector exception is
    // never called, whatever started it (a connection made before the profile was turned on, the
    // inspector, MCP Apps). Read from the file for every call.
    const restricted = restrictedProfileMcpRefusal(
      await loadEffectiveRestrictedProfile(this.env ? { env: this.env } : {}),
      request.serverName,
    );
    if (restricted) throw new Error(restricted);
    // The call's deadline is shown on its requests; its end cancels them (specs/mcp-elicitation.md).
    const callTimeoutMs =
      options.timeoutMs ?? toolCallTimeoutMs(this.records.get(request.serverName)?.config);
    const untrack = options.elicitation
      ? this.elicitationRouter.track(
          request.serverName,
          options.elicitation.taskKey,
          options.elicitation.handler,
          Date.now() + callTimeoutMs,
        )
      : undefined;
    try {
      return await this.callToolTracked(request, options);
    } finally {
      untrack?.();
    }
  }

  protected override async callToolTracked(
    request: McpCallToolRequest,
    options: InternalMcpCallToolOptions,
  ): Promise<McpToolCallResult> {
    // A started deferred server stays while calls run; the idle wait restarts at the last call's end.
    this.beginDeferredCall(request.serverName);
    try {
      return await this.callToolTrackedInner(request, options);
    } finally {
      this.endDeferredCall(request.serverName);
    }
  }

  private async callToolTrackedInner(
    request: McpCallToolRequest,
    options: InternalMcpCallToolOptions,
  ): Promise<McpToolCallResult> {
    const initialRecord = this.records.get(request.serverName);
    const timeoutMs = options.timeoutMs ?? toolCallTimeoutMs(initialRecord?.config);
    const deadline = createMcpDeadline(timeoutMs);
    // Progress resets the idle timeout; this hard limit spans every leg (specs/mcp-tool-progress.md).
    const progress = createMcpToolCallProgressBudget(timeoutMs, options);
    const timeoutMessage = `MCP tool ${request.serverName}/${request.toolName} timed out after ${timeoutMs}ms`;
    const pending = initialRecord?.connecting;
    if (pending) {
      await waitWithinMcpDeadline(pending, deadline, timeoutMessage, options.signal);
    }

    // Connect-on-first-call: the first call starts a deferred server; concurrent first calls share one start.
    const deferred = this.records.get(request.serverName);
    if (deferred?.deferred && !deferred.client) {
      await waitWithinMcpDeadline(
        this.activateDeferredServer(request.serverName, deferred),
        deadline,
        timeoutMessage,
        options.signal,
      );
    }

    // Execution-time admission reconnect: reconnects disconnected servers and servers that
    // retained their tool catalog after `oauth_authorization_failed` or exhausted `builtin` restarts.
    const unavailable = this.records.get(request.serverName);
    if (
      unavailable &&
      (unavailable.status.status === "disconnected" ||
        shouldRetainCatalogOnFailure(unavailable.config, unavailable.status, request.serverName))
    ) {
      this.resetBuiltinRestartWindow(request.serverName);
      await waitWithinMcpDeadline(
        this.reconnectForCall(request.serverName, unavailable.config),
        deadline,
        timeoutMessage,
        options.signal,
      );
    }

    const record = this.records.get(request.serverName);
    if (!record?.client || record.status.status !== "connected") {
      throw new Error(`MCP server is not connected: ${request.serverName}`);
    }

    // Only a POST 404 after a session ID was established signals Streamable HTTP session expiry.
    const hadSessionId =
      record.transport instanceof StreamableHTTPClientTransport &&
      record.transport.sessionId !== undefined;

    try {
      return await this.callToolOnClient(
        record.client,
        request,
        remainingMcpDeadlineMs(deadline, timeoutMessage),
        options.signal,
        progress,
        timeoutMessage,
      );
    } catch (error) {
      const trigger = classifyInteractiveAuthorizationTrigger(error);
      if (trigger && record.config.type !== "stdio") {
        return await this.recoverToolCallAuthorization({
          error,
          record,
          request,
          deadline,
          timeoutMessage,
          trigger,
          progress,
          ...(options.signal ? { signal: options.signal } : {}),
        });
      }

      // Single transparent reconnect + retry for Streamable HTTP session expiry or connection close.
      if (
        isRetryableCallError(error, { type: record.config.type, hadSessionId }) &&
        options.retryAllowed?.() !== false
      ) {
        const revived = await this.reconnectForStreamableHttpRetry({
          name: request.serverName,
          record: record as McpServerRecord & { client: McpClient },
          toolName: request.toolName,
          deadline,
          timeoutMessage,
          options,
        });
        if (!revived) throw error;
        return await this.callToolOnClient(
          revived.client,
          request,
          remainingMcpDeadlineMs(deadline, timeoutMessage),
          options.signal,
          progress,
          timeoutMessage,
        );
      }

      // Defense against stdio `onclose` race where transport throws bare "Not connected".
      if (
        record.config.type !== "stdio" || !(error instanceof Error) ||
        error.constructor !== Error || error.message !== "Not connected" ||
        options.retryAllowed?.() === false
      ) throw error;
      try {
        await waitWithinMcpDeadline(
          this.reconnectForCall(request.serverName, record.config),
          deadline,
          timeoutMessage,
          options.signal,
        );
      } catch (reconnectError) {
        this.logger?.warn("MCP server reconnect failed", {
          error: reconnectError instanceof Error ? reconnectError.message : String(reconnectError),
          event: "mcp.server.reconnect.failed",
          mcpServerName: request.serverName,
          status: "failed",
        });
        throw error;
      }
      const revived = this.records.get(request.serverName);
      if (!revived?.client || revived.status.status !== "connected") throw error;
      return await this.callToolOnClient(
        revived.client,
        request,
        remainingMcpDeadlineMs(deadline, timeoutMessage),
        options.signal,
        progress,
        timeoutMessage,
      );
    }
  }

  /**
   * Single transparent reconnect for Streamable HTTP session expiry / connection close:
   * - Invalidates the dead client (reusing any already-started shared recovery task).
   * - Waits up to `min(MCP_RECONNECT_WAIT_MS, remainingCallBudget)` without reporting a reconnect
   *   cap expiry as a tool timeout (only the caller's own budget reports a tool timeout).
   * - Verifies adapter is open, config key unchanged, status connected, lease still valid, and
   *   requested tool still exposed before authorizing the single retry.
   */
  private async reconnectForStreamableHttpRetry(input: {
    name: string;
    record: McpServerRecord & { client: McpClient };
    toolName: string;
    deadline: ReturnType<typeof createMcpDeadline>;
    timeoutMessage: string;
    options: InternalMcpCallToolOptions;
  }): Promise<(McpServerRecord & { client: McpClient }) | undefined> {
    if (this.adapterClosed) return undefined;
    const { name, record, options } = input;
    const pending =
      this.invalidateConnectionForRetry(name, record.client) ?? this.records.get(name)?.connecting;

    if (pending) {
      const capAt = Date.now() + MCP_RECONNECT_WAIT_MS;
      const boundedExpiresAt = Math.min(input.deadline.expiresAt, capAt);
      try {
        await waitWithinMcpDeadline(
          pending,
          { ...input.deadline, expiresAt: boundedExpiresAt },
          input.timeoutMessage,
          options.signal,
        );
      } catch (waitError) {
        // Reconnect cap expired before caller's own call deadline: fall back to original error.
        if (waitError instanceof McpTimeoutError && capAt < input.deadline.expiresAt) {
          return undefined;
        }
        throw waitError;
      }
    }

    if (this.adapterClosed || options.retryAllowed?.() === false) return undefined;
    const revived = this.records.get(name);
    if (
      !revived?.client ||
      revived.status.status !== "connected" ||
      !sameMcpServerConfig(revived.config, record.config)
    ) {
      return undefined;
    }
    if (!isMcpToolExposed(input.toolName, revived.config)) return undefined;
    if (
      revived.tools.length > 0 &&
      !revived.tools.some((tool) => tool.toolName === input.toolName)
    ) {
      return undefined;
    }
    return revived as McpServerRecord & { client: McpClient };
  }

  protected override async callToolOnClient(
    client: McpClient,
    request: McpCallToolRequest,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    progress: McpToolCallProgressBudget,
    timeoutMessage?: string,
  ): Promise<McpToolCallResult> {
    const resolvedTimeoutMessage =
      timeoutMessage ?? `MCP tool ${request.serverName}/${request.toolName} timed out after ${timeoutMs}ms`;
    const logBase = {
      event: "mcp.tool.call",
      mcpServerName: request.serverName,
      mcpToolName: request.toolName,
      module: "adapters.mcp",
      timeoutMs,
    };
    const argumentKeys = Object.keys(request.arguments ?? {}).sort();
    this.logger?.debug("MCP tool call started", {
      ...logBase,
      argumentKeys,
      status: "started",
    });

    const startedAt = Date.now();
    try {
      const result = await client.callTool(
        {
          name: request.toolName,
          arguments: request.arguments ?? {},
          ...(request.trace || request.runtimeScope || request.workspaceKey || request.workspacePath
            ? { _meta: mcpRequestMeta(request) }
            : {}),
        },
        {
          signal,
          timeout: timeoutMs,
          // The SDK sends a progressToken only when `onprogress` is set; without it a server cannot
          // report progress and `resetTimeoutOnProgress` never applies (specs/mcp-tool-progress.md).
          resetTimeoutOnProgress: true,
          maxTotalTimeout: Math.max(timeoutMs, remainingMcpTotalMs(progress)),
          onprogress: (report: unknown) => {
            const parsed = parseMcpToolProgress(report);
            if (!parsed || !progress.onProgress) return;
            try {
              progress.onProgress(parsed);
            } catch (error) {
              this.logger?.warn("MCP tool progress listener failed", {
                ...logBase,
                error: error instanceof Error ? error.message : String(error),
                status: "failed",
              });
            }
          },
        },
      );

      const taskHandle = mcpTaskHandle(result);
      if (taskHandle) {
        return await followMcpTask(client, taskHandle, {
          deadlineAt: startedAt + timeoutMs,
          signal,
          timeoutMessage: resolvedTimeoutMessage,
        });
      }

      const durationMs = Date.now() - startedAt;
      const isError = typeof result.isError === "boolean" ? result.isError : false;
      const outcome = {
        ...logBase,
        contentBlocks: Array.isArray(result.content) ? result.content.length : 0,
        durationMs,
        hasStructuredContent: result.structuredContent !== undefined,
        isError,
      };
      if (isError) {
        this.logger?.warn("MCP tool returned an error", { ...outcome, status: "failed" });
      } else {
        this.logger?.debug("MCP tool call completed", { ...outcome, status: "completed" });
      }

      const meta = isRecord(result._meta) ? result._meta : undefined;
      return {
        content: Array.isArray(result.content)
          ? (result.content as McpContentBlock[])
          : [{ type: "text", text: "" }],
        structuredContent: result.structuredContent,
        isError: typeof result.isError === "boolean" ? result.isError : undefined,
        _meta: meta,
      };
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const message = error instanceof Error ? error.message : String(error);
      const timedOut =
        /timed?\s*out|timeout/i.test(message) ||
        (error instanceof Error && error.name === "AbortError");
      this.logger?.warn("MCP tool call failed", {
        ...logBase,
        argumentKeys,
        durationMs,
        error: message,
        errorName: error instanceof Error ? error.name : "unknown",
        status: "failed",
        timedOut,
        ...(timedOut ? { budgetExhausted: durationMs >= timeoutMs * 0.9 } : {}),
      });
      if (!signal?.aborted && /request timed out|maximum total timeout/i.test(message)) {
        throw new McpTimeoutError(resolvedTimeoutMessage);
      }
      if (error instanceof SdkError && error.code === SdkErrorCode.InputRequiredRoundsExceeded) {
        throw new Error(
          `MCP tool ${request.serverName}/${request.toolName} still needed input after ${MCP_MRTR_MAX_ROUNDS} rounds`,
          { cause: error },
        );
      }
      throw error;
    }
  }
}

/** The call budget: the server's tool timeout, else its general timeout, else the default. */
function toolCallTimeoutMs(config: McpServerConfig | undefined): number {
  return config?.toolTimeoutMs ?? config?.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
}
