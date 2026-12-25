import { isDeepStrictEqual } from "node:util";
import type { McpCallToolRequest, McpServerConfig, McpServerStatus, McpToolCallResult } from "@orvlet/contracts";
import { resolveAuthorizationCodeOAuthConfig } from "./oauth.js";
import type { McpToolCallProgressBudget } from "./tool-progress.js";
import {
  interactiveAuthorizationFailureKind,
  type InteractiveAuthorizationTrigger,
} from "./oauth-errors.js";
import { type McpDeadline, remainingMcpDeadlineMs, waitWithinMcpDeadline } from "./timeout.js";
import type { McpClient, McpTransport, AuthorizationCodeOAuthConfig, McpServerRecord } from "./adapter-types.js";
import { DEFAULT_MCP_TIMEOUT_MS } from "./adapter-policy.js";
import { McpAdapterAuthorization } from "./adapter-authorization.js";

export abstract class McpAdapterToolAuthorization extends McpAdapterAuthorization {
  protected override async reconnectForCall(name: string, config: McpServerConfig): Promise<void> {
    this.logger?.warn("MCP server reconnecting after lost connection", {
      event: "mcp.server.reconnect.started",
      mcpServerName: name,
      status: "started",
      transport: config.type,
    });
    // A lost connection is re-made for real, never as a deferred listing.
    const { deferredTools: _static, ...liveConfig } = config;
    await this.connectServer(name, liveConfig as McpServerConfig);
  }

  /**
   * Recovery of certification: Phase 2 Interaction authorization → Phase 1 Reconnected → The original tool call Try it safely once again.
   *
   * Sharing with the construction period `runInteractiveOAuthAuthorization`, So flying alone, fencing, caller The budget is completely consistent.
   */
  protected override async recoverToolCallAuthorization(input: {
    deadline: McpDeadline;
    error: unknown;
    record: McpServerRecord;
    request: McpCallToolRequest;
    signal?: AbortSignal;
    progress: McpToolCallProgressBudget;
    timeoutMessage: string;
    trigger: InteractiveAuthorizationTrigger;
  }): Promise<McpToolCallResult> {
    const { record, request } = input;
    const config = record.config;
    if (config.type === "stdio") throw input.error;
    const oauthConfig = resolveAuthorizationCodeOAuthConfig(config);
    if (!oauthConfig) throw input.error;

    this.logger?.warn("MCP tool call requires OAuth authorization", {
      event: "mcp.oauth.tool_call.authorization_required",
      mcpServerName: request.serverName,
      oauthTriggerReason: input.trigger.reason,
      status: "started",
      toolName: request.toolName,
    });

    const recovery = this.ensureToolCallAuthorizationRecovery({
      config,
      name: request.serverName,
      oauthConfig,
      record,
      trigger: input.trigger,
    });
    const recoveredStatus = await waitWithinMcpDeadline(
      recovery,
      input.deadline,
      input.timeoutMessage,
      input.signal,
    );
    if (recoveredStatus.status !== "connected") {
      throw input.error;
    }

    const revived = this.records.get(request.serverName);
    if (!revived?.client || revived.status.status !== "connected") throw input.error;
    return await this.callToolOnClient(
      revived.client,
      request,
      remainingMcpDeadlineMs(input.deadline, input.timeoutMessage),
      input.signal,
      input.progress,
      input.timeoutMessage,
    );
  }

  /**
   * Create or reuse operating periods OAuth Recovery – Complete Phase 2 → Phase 1 by adapter-owned record to hold;
   * tool caller Only wait, not to use your own AbortSignal terminate the sharing transactions.
   */
  protected override ensureToolCallAuthorizationRecovery(input: {
    config: Extract<McpServerConfig, { type: "http" | "sse" }>;
    name: string;
    oauthConfig: AuthorizationCodeOAuthConfig;
    record: McpServerRecord;
    trigger: InteractiveAuthorizationTrigger;
  }): Promise<McpServerStatus> {
    const current = this.records.get(input.name);
    if (
      current?.connecting &&
      current.status.status === "connecting" &&
      isDeepStrictEqual(current.config, input.config)
    ) {
      return current.connecting;
    }

    const generation = this.nextConnectionGeneration(input.name);
    const abortController = new AbortController();
    const recoveryRecord: McpServerRecord = {
      abortController,
      config: input.config,
      status: this.createStatus(input.config, "connecting", {
        toolCount: input.record.tools.length,
      }),
      // The operating tool is core Advertising; retained during restoration period descriptor, Avoid setting pages/Loan port error judgment tools disappear.
      tools: input.record.tools,
    };
    this.records.set(input.name, recoveryRecord);
    const connecting = this.runToolCallAuthorizationRecovery({
      abortController,
      config: input.config,
      generation,
      name: input.name,
      oauthConfig: input.oauthConfig,
      previousClient: input.record.client,
      previousTransport: input.record.transport,
      trigger: input.trigger,
    });
    recoveryRecord.connecting = connecting;
    return connecting;
  }

  protected override async runToolCallAuthorizationRecovery(input: {
    abortController: AbortController;
    config: Extract<McpServerConfig, { type: "http" | "sse" }>;
    generation: number;
    name: string;
    oauthConfig: AuthorizationCodeOAuthConfig;
    previousClient?: McpClient;
    previousTransport?: McpTransport;
    trigger: InteractiveAuthorizationTrigger;
  }): Promise<McpServerStatus> {
    const startedAt = Date.now();
    try {
      // The original transport The hand and token It has failed and must be shared owner United retirement; cannot be called connectServer,
      // otherwise closeRecord will abort recoveryRecord own controller, Formation of cancellation.
      await this.closeClientAndTransport(input.name, input.previousClient, input.previousTransport);
      const outcome = await this.runInteractiveOAuthAuthorization({
        config: input.config,
        generation: input.generation,
        name: input.name,
        oauthConfig: input.oauthConfig,
        serverUrl: input.config.url,
        signal: input.abortController.signal,
        trigger: input.trigger,
      });
      if (outcome.status === "authorized" || outcome.status === "already-authorized") {
        return await this.openServerConnection({
          config: input.config,
          generation: input.generation,
          name: input.name,
          oauthAuthorizationAttempted: true,
          signal: input.abortController.signal,
          timeoutMs: input.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS,
        });
      }
      return await this.failConnection({
        config: input.config,
        error:
          outcome.status === "pending"
            ? new Error(
                `MCP server ${input.name} OAuth authorization is still in progress; complete it in the browser and reconnect`,
              )
            : outcome.error,
        failureKind:
          outcome.status === "pending"
            ? "oauth_authorization_failed"
            : interactiveAuthorizationFailureKind(outcome.error),
        generation: input.generation,
        name: input.name,
        startedAt,
      });
    } catch (error) {
      // Defense Border: Sharing recovery promise must be total operation. Any new future adjustment is unusual
      // Combined to failed record, cannot stay rejected connecting promise Continued pollution snapshot.
      return await this.failConnection({
        config: input.config,
        error,
        failureKind: "oauth_authorization_failed",
        generation: input.generation,
        name: input.name,
        startedAt,
      });
    }
  }


}
