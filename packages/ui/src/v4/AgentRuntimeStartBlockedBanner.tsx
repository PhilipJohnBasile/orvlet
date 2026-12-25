import { memo, useCallback, useEffect, useState } from "react";
import type { OrvletAgentRuntimeStartBlock } from "@orvlet/services";
import {
  TID_V4_AGENT_RUNTIME_START_BLOCKED_BANNER,
  TID_V4_AGENT_RUNTIME_START_BLOCKED_RETRY,
} from "@orvlet/shared";
import { useServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";

interface AgentRuntimeStartBlockedBannerProps {
  workspacePath: string;
  workspaceIdentity?: string;
}

/**
 * Shown when the workspace's agent runtime failed at startup repeatedly and the Local Host stopped
 * restarting it (specs/process-lifecycle.md, "Restart backoff and crash-loop stop"). "Try again"
 * clears the stop and starts the runtime once; nothing restarts it in the background meanwhile.
 */
export const AgentRuntimeStartBlockedBanner = memo(function AgentRuntimeStartBlockedBanner({
  workspacePath,
  workspaceIdentity,
}: AgentRuntimeStartBlockedBannerProps) {
  const { intl } = useOrvletIntl();
  const { orvletAgentService } = useServices();
  const [block, setBlock] = useState<OrvletAgentRuntimeStartBlock | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);

  useEffect(() => {
    const target = {
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    };
    let disposed = false;
    // A Host from before this feature has neither method; the banner then never shows.
    const subscription = orvletAgentService.onDynamicAgentRuntimeStartBlock?.(target)((next) => {
      if (!disposed) setBlock(next);
    });
    void orvletAgentService
      .getAgentRuntimeStartBlock?.(target)
      .then((current) => {
        if (!disposed) setBlock((previous) => previous ?? current);
      })
      .catch((error: unknown) => {
        logger.debug("[agent-runtime] start block read failed", { error });
      });
    return () => {
      disposed = true;
      subscription?.dispose();
    };
  }, [orvletAgentService, workspaceIdentity, workspacePath]);

  const handleRetry = useCallback(() => {
    if (!orvletAgentService.retryAgentRuntimeStart) return;
    setRetrying(true);
    setRetryError(null);
    void orvletAgentService
      .retryAgentRuntimeStart({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      })
      .catch((error: unknown) => {
        // A runtime that fails again sets a new stop through the event; show anything else here.
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("[agent-runtime] Try again failed", { message });
        setRetryError(message);
      })
      .finally(() => setRetrying(false));
  }, [orvletAgentService, workspaceIdentity, workspacePath]);

  if (!block) return null;

  return (
    <div
      role="alert"
      data-testid={TID_V4_AGENT_RUNTIME_START_BLOCKED_BANNER}
      className="mb-3 flex w-full shrink-0 flex-wrap items-start gap-2 rounded-xl border border-border bg-card px-3 py-2 text-ui-base text-foreground backdrop-blur-md"
    >
      <div className="min-w-0 flex-1 space-y-1">
        <p className="font-medium">{intl.formatMessage({ id: "agentRuntime.startBlocked.title" })}</p>
        <p>
          {block.failureCount > 1
            ? intl.formatMessage(
                { id: "agentRuntime.startBlocked.message.other" },
                { count: block.failureCount },
              )
            : intl.formatMessage({ id: "agentRuntime.startBlocked.message.one" })}
        </p>
        {block.detail ? (
          <p className="break-words font-mono text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "agentRuntime.startBlocked.detail" }, { detail: block.detail })}
          </p>
        ) : null}
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "agentRuntime.startBlocked.hint" })}
        </p>
        {retryError ? (
          <p className="break-words text-ui-sm text-foreground-subtle">
            {intl.formatMessage(
              { id: "agentRuntime.startBlocked.retryFailed" },
              { message: retryError },
            )}
          </p>
        ) : null}
      </div>
      {orvletAgentService.retryAgentRuntimeStart ? (
        <button
          type="button"
          data-testid={TID_V4_AGENT_RUNTIME_START_BLOCKED_RETRY}
          className="shrink-0 rounded-md bg-primary px-2.5 py-1 text-primary-foreground hover:bg-primary/80 disabled:opacity-60"
          disabled={retrying}
          onClick={handleRetry}
        >
          {intl.formatMessage({
            id: retrying ? "agentRuntime.startBlocked.retrying" : "agentRuntime.startBlocked.retry",
          })}
        </button>
      ) : null}
    </div>
  );
});
