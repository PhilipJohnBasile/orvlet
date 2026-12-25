/**
 * Welcome wizard agent readiness (specs/onboarding.md, "Welcome wizard", row 3197): reads the
 * existing terminal-agent catalog so readiness matches the exact command the terminal will use.
 * The check is local and read-only; no agent starts and no credential is read.
 */
import { useCallback, useEffect, useState } from "react";
import type { TerminalAgentListItem } from "@orvlet/shared/agent-launcher-extras";
import type { IServiceAccessor } from "@orvlet/services";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * @param services The workspace's Host accessor (local or the remote workspace's own Host). The
 *   caller passes the same accessor the terminal opens through, so readiness never mixes Hosts.
 */
export function useWelcomeAgentReadiness(
  enabled: boolean,
  services: IServiceAccessor | null,
): {
  items: readonly TerminalAgentListItem[] | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
} {
  const { intl } = useOrvletIntl();
  const service = services?.agentLauncherService;
  const [items, setItems] = useState<readonly TerminalAgentListItem[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!service?.listTerminalAgents) {
      setItems(null);
      setLoading(false);
      setError(intl.formatMessage({ id: "onboarding.welcomeWizard.agents.unavailable" }));
      return;
    }
    setLoading(true);
    try {
      setItems(await service.listTerminalAgents());
      setError(null);
    } catch (failure) {
      logger.warn("[welcome-wizard] agent readiness failed", { error: errorText(failure) });
      setItems(null);
      setError(
        intl.formatMessage(
          { id: "onboarding.welcomeWizard.agents.checkFailed" },
          { error: errorText(failure) },
        ),
      );
    } finally {
      setLoading(false);
    }
  }, [intl, service]);

  useEffect(() => {
    if (!enabled) return;
    void refresh();
  }, [enabled, refresh]);

  return { items, loading, error, refresh };
}
