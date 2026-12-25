import { useCallback, useEffect, useState } from "react";
import type { SipApplyResult } from "@orvlet/shared/sip-call-control";
import type { SipCallView, SipConnectorConfig, SipLocalDecision } from "@orvlet/services";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

/**
 * The SIP call state owned by this Mac's Local Host (specs/sip-call-control-row1536.md). The Host
 * verifies signatures and owns every transition; this hook only shows the visible state and asks
 * for local decisions.
 */
type SystemServiceLike = {
  getSipCallState?: () => Promise<SipCallView>;
  sipLocalDecision?: (request: { decision: SipLocalDecision; transferTarget?: string }) => Promise<SipApplyResult>;
  connectSip?: (config: SipConnectorConfig) => Promise<SipCallView>;
  disconnectSip?: () => Promise<SipCallView>;
};

/** While a SIP account is connected, remote events change the state: read it once a second. */
const CONNECTED_REFRESH_MS = 1_000;

export function useSipCall() {
  const systemService = (useOptionalBaseWorkspaceServices()?.systemService ?? null) as SystemServiceLike | null;
  const unavailable = typeof systemService?.getSipCallState !== "function";
  const [view, setView] = useState<SipCallView | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (typeof systemService?.getSipCallState !== "function") return;
    setView(await systemService.getSipCallState());
  }, [systemService]);

  useEffect(() => {
    if (unavailable) return;
    refresh().catch((cause: unknown) => {
      logger.warn("[sip-call] reading call state failed", {
        error: cause instanceof Error ? cause.message : String(cause),
      });
    });
  }, [refresh, unavailable]);

  const phase = view?.connection?.phase;
  useEffect(() => {
    if (unavailable || (phase !== "registered" && phase !== "connecting")) return;
    const timer = setInterval(() => {
      refresh().catch(() => undefined);
    }, CONNECTED_REFRESH_MS);
    return () => clearInterval(timer);
  }, [phase, refresh, unavailable]);

  const connect = useCallback(
    async (config: SipConnectorConfig) => {
      if (typeof systemService?.connectSip !== "function") return;
      const next = await systemService.connectSip(config);
      setView(next);
      setNotice(next.connection.phase === "registered" ? null : (next.connection.error ?? null));
    },
    [systemService],
  );

  const disconnect = useCallback(async () => {
    if (typeof systemService?.disconnectSip !== "function") return;
    setView(await systemService.disconnectSip());
  }, [systemService]);

  const decide = useCallback(
    async (decision: SipLocalDecision, transferTarget?: string) => {
      if (typeof systemService?.sipLocalDecision !== "function") return;
      const result = await systemService.sipLocalDecision({
        decision,
        ...(transferTarget ? { transferTarget } : {}),
      });
      setNotice(result.notice ?? (result.accepted ? null : `That action is not available now (${result.refusal ?? "refused"}).`));
      await refresh();
    },
    [systemService, refresh],
  );

  return {
    view,
    unavailable,
    notice,
    decide,
    refresh,
    connect,
    disconnect,
    canConnect: typeof systemService?.connectSip === "function",
  };
}
