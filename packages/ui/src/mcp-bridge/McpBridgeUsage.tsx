// Answers `usage.read` (specs/mcp-server-mode.md, "Usage"): the window's local usage snapshot,
// plus — for a named task this window holds — the provider rate limits that task's workspace agent
// last saw, read exactly as the `/limits` dialog reads them (specs/rate-limits-and-reset.md).
import { useEffect, useRef } from "react";
import {
  mcpBridgeError,
  type AppUsageRange,
  type McpBridgeError,
} from "@orvlet/shared";
import type { ProviderRateLimitSnapshot } from "@orvlet/shared/provider-rate-limits";
import type { AgentManagerEntry } from "@/agent-manager/agentManagerModel.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { buildMcpBridgeUsage } from "@/mcp-bridge/mcpBridgeProjection.js";

type Outcome = { ok: true; result: unknown } | { ok: false; error: McpBridgeError };

export function McpBridgeUsage({
  range,
  entry,
  respond,
}: {
  range: AppUsageRange;
  /** The named task, when the request carried one; it only routes the rate-limit read. */
  entry?: AgentManagerEntry;
  respond(outcome: Outcome): void;
}) {
  const { orvletAgentService, usageStatsService } = useServices();
  const latest = useRef({ respond });
  latest.current = { respond };
  const startedRef = useRef(false);

  useEffect(() => {
    if (startedRef.current) return undefined;
    startedRef.current = true;
    void (async () => {
      try {
        const snapshot = await usageStatsService.getAppUsageSnapshot({ range });
        let providers: ProviderRateLimitSnapshot[] | undefined;
        let note: string | undefined;
        if (!entry) {
          note = "Pass task_id (from list_tasks) to include the provider-reported rate limits that task's workspace agent last saw.";
        } else if (typeof orvletAgentService.readProviderRateLimits !== "function") {
          note = "Provider rate limits are not available in this Orvlet.";
        } else {
          try {
            const result = await orvletAgentService.readProviderRateLimits({
              workspacePath: entry.workspacePath,
              ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
              sessionId: entry.taskId,
            });
            providers = result.providers;
            if (providers.length === 0) {
              note = "No provider has reported rate limits since the agent started. Local servers usually send none.";
            }
          } catch (error) {
            logger.warn("[mcp-bridge] provider rate limits could not be read", { error });
            note = "Provider rate limits could not be read for this task's workspace.";
          }
        }
        latest.current.respond({ ok: true, result: buildMcpBridgeUsage(snapshot, providers, note) });
      } catch (error) {
        logger.warn("[mcp-bridge] usage could not be read", { error });
        latest.current.respond({
          ok: false,
          error: mcpBridgeError("unavailable", "Usage could not be read."),
        });
      }
    })();
    return undefined;
  }, [entry, orvletAgentService, range, usageStatsService]);

  return null;
}
