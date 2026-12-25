// Network allowlist asks of the command sandbox (specs/command-sandbox.md, "Asking"): a running Bash
// command's request to an unlisted host is asked through the same broker as tool approvals, in the
// task that ran the command, with the options policy `network-access`.

import {
  traceContextToLogContext,
  type PermissionBrokerRequest,
  type PermissionUpdate,
  type TraceContext,
} from "@orvlet/contracts";
import { NETWORK_ACCESS_TOOL_NAME } from "@orvlet/shared/command-sandbox";
import type {
  ExecutableToolCall,
  NetworkAccessAnswer,
  NetworkAccessApprovalPort,
  NetworkAccessDecisionLog,
} from "../types.js";
import { resolveApprovalControls } from "./approval-controls.js";
import { emitPermissionRequested, emitPermissionResolved } from "./events.js";
import {
  loadProjectPermissionRuleset,
  persistProjectPermissionUpdates,
} from "./permission-rules-persistence.js";
import type { ToolExecutorDeps } from "./types.js";

export const NETWORK_ACCESS_RULE_ID = "sandbox.networkAllowlist";

/** The only rule an "Always" answer may store: exactly this host. */
export function networkAccessProjectRule(host: string): PermissionUpdate[] {
  return [
    {
      type: "addRules",
      behavior: "allow",
      rules: [{ toolName: NETWORK_ACCESS_TOOL_NAME, ruleContent: host }],
    },
  ];
}

const identityProjection = <T,>(value: T): T => value;

export function createNetworkAccessApprovalPort(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  traceContext: TraceContext,
  projectSecretData: <T>(value: T) => T = identityProjection,
): NetworkAccessApprovalPort {
  return {
    async rules() {
      const ruleset = await loadProjectPermissionRuleset(deps);
      const pick = (list: unknown): string[] =>
        (Array.isArray(list) ? list : [])
          .filter(
            (rule): rule is { toolName: string; ruleContent: string } =>
              typeof rule === "object" &&
              rule !== null &&
              (rule as { toolName?: unknown }).toolName === NETWORK_ACCESS_TOOL_NAME &&
              typeof (rule as { ruleContent?: unknown }).ruleContent === "string",
          )
          .map((rule) => rule.ruleContent);
      // "Allow for this session" grants (row 1817) are in memory, exact hosts, and end with the session.
      const sessionAllow = deps.permissionService
        .sessionAllowRules(NETWORK_ACCESS_TOOL_NAME)
        .map((rule) => rule.ruleContent)
        .filter((content): content is string => typeof content === "string" && content.length > 0);
      return { allow: [...pick(ruleset?.allow), ...sessionAllow], deny: pick(ruleset?.deny) };
    },

    async ask(request, signal): Promise<NetworkAccessAnswer> {
      // Declined automatically when the user chose so for network prompts (specs/approval-controls.md).
      if ((await resolveApprovalControls(deps)).autoReject.has("network")) {
        deps.logger?.info("Network access declined automatically", {
          ...traceContextToLogContext(traceContext),
          event: "tool.permission.auto_rejected",
          kind: "network",
          module: "core.tool.executor",
          status: "failed",
          toolCallId: toolCall.id,
          toolName: NETWORK_ACCESS_TOOL_NAME,
        });
        return "deny";
      }
      const requestId = `perm_${crypto.randomUUID()}`;
      const networkCall: ExecutableToolCall = { ...toolCall, name: NETWORK_ACCESS_TOOL_NAME };
      const input = {
        host: request.host,
        port: request.port,
        command: request.command,
        ...(request.protocol ? { protocol: request.protocol } : {}),
      };
      const reason = `A sandboxed command wants to connect to ${request.host} on port ${request.port}${request.protocol ? ` over ${request.protocol}` : ""}, which is not in this project's network allowlist.`;
      // The approval UI and its digest bind this call's display action, not the filled command.
      // Internal grant calculation still uses the exact host from `request.host` below.
      const displayInput = projectSecretData(input);
      const displayReason = projectSecretData(reason);
      const displaySuggestions = projectSecretData(networkAccessProjectRule(request.host));
      const suggestedPermissionUpdates = networkAccessProjectRule(request.host);
      await emitPermissionRequested(
        deps,
        networkCall,
        displayInput,
        requestId,
        "high",
        displayReason,
        displaySuggestions,
        traceContext,
        { optionsPolicy: "network-access" },
      );
      let answer: NetworkAccessAnswer = "deny";
      let resolutionReason = "Denied";
      try {
        const result = await deps.permissionBroker.requestPermission(
          {
            input: displayInput,
            mode: deps.getMode(),
            reason: displayReason,
            requestId,
            requestedAt: new Date(),
            riskLevel: "high",
            ruleId: NETWORK_ACCESS_RULE_ID,
            sessionId: deps.sessionId,
            suggestedPermissionUpdates: displaySuggestions,
            optionsPolicy: "network-access",
            toolCallId: toolCall.id as PermissionBrokerRequest["toolCallId"],
            toolName: NETWORK_ACCESS_TOOL_NAME,
            traceId: traceContext.traceId,
            turnId: traceContext.turnId ?? deps.turnId,
          },
          { signal, timeoutMs: deps.permissionTimeoutMs },
        );
        if (result.decision === "allow") {
          // Whatever the answer carries, "Always" stores only the exact host of this ask.
          if (result.sessionPermissionUpdates?.length) {
            // "Allow for this session": exactly this host, in memory, never persisted.
            deps.permissionService.grantSessionPermission(suggestedPermissionUpdates);
            answer = "session";
            resolutionReason = "Approved for this session";
          } else if (result.permissionUpdates?.length) {
            await persistProjectPermissionUpdates(deps, suggestedPermissionUpdates, traceContext);
            answer = "project";
            resolutionReason = "Approved for this project";
          } else {
            answer = "once";
            resolutionReason = "Approved once";
          }
        } else {
          resolutionReason = result.reason ?? "Denied";
        }
      } catch (error) {
        answer = "deny";
        resolutionReason = signal.aborted
          ? "Cancelled"
          : error instanceof Error
            ? error.message
            : "The approval request failed.";
      }
      await emitPermissionResolved(
        deps,
        networkCall,
        requestId,
        {
          decision: answer === "deny" ? "deny" : "allow",
          reason: projectSecretData(resolutionReason),
          resolvedAt: new Date(),
        },
        traceContext,
      );
      return answer;
    },

    log(entry: NetworkAccessDecisionLog) {
      // Host, port, decision and source only: never credentials, headers, paths or queries.
      deps.logger?.info("Command sandbox network decision", {
        ...traceContextToLogContext(traceContext),
        event: "command_sandbox.network.decision",
        module: "core.tool.executor",
        status: entry.allowed ? "completed" : "failed",
        toolCallId: toolCall.id,
        host: projectSecretData(entry.host),
        port: entry.port,
        decision: entry.allowed ? "allow" : "deny",
        source: projectSecretData(entry.source),
      });
    },
  };
}
