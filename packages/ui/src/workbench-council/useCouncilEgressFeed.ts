// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Live Zero-Egress feed for the workspace council header (row 3411, specs/council-r7-seat2-live-desktop-wiring.md).
 * Reads the real outbound-connection audit log through the Host's system service and the real "Work offline" and
 * audit-log settings, and returns the input the Zero-Egress badge evaluates. Polls while the council slot is mounted;
 * local only, no telemetry.
 */
import { useEffect, useRef, useState } from "react";
import type { NetworkAuditView } from "@orvlet/shared";
import type { ZeroEgressBadgeInput } from "@orvlet/shared/workbench/zero-egress-and-savings";
import { useSettings } from "../hooks/useSettingService.js";
import { useOptionalBaseWorkspaceServices } from "../hooks/useWorkspaceServices.js";

const POLL_MS = 10_000;
/** The renderer window's start: "this session" for the badge is everything since this window opened. */
const WINDOW_STARTED_AT_MS = Date.now();

export function useCouncilEgressFeed(activeSessionId: string | undefined): ZeroEgressBadgeInput | undefined {
  const { settings } = useSettings();
  const systemService = useOptionalBaseWorkspaceServices()?.systemService ?? null;
  const [audit, setAudit] = useState<NetworkAuditView | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    const getNetworkAudit = systemService?.getNetworkAudit?.bind(systemService);
    if (typeof getNetworkAudit !== "function") return () => { aliveRef.current = false; };
    const read = async () => {
      try {
        const view = await getNetworkAudit({ limit: 500 });
        if (aliveRef.current) setAudit(view);
      } catch {
        // The badge stays on its last value; Settings shows the read error.
      }
    };
    void read();
    const timer = setInterval(() => void read(), POLL_MS);
    return () => {
      aliveRef.current = false;
      clearInterval(timer);
    };
  }, [systemService]);

  if (!audit) return undefined;
  return {
    sessionId: activeSessionId ?? "workspace",
    sessionStartedAtMs: WINDOW_STARTED_AT_MS,
    auditLoggingActive: settings?.networkAuditLog === true || settings?.offlineMode === true,
    workOfflineEnforced: settings?.offlineMode === true,
    records: audit.entries,
  };
}
