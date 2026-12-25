// Settings → Privacy & network → Work offline and the outbound connection audit log
// (specs/offline-mode.md). The switch is the desktop setting `offlineMode`; every Orvlet process
// follows it. The log is read from this Mac's Host.
import { useCallback, useEffect, useState } from "react";
import type { NetworkAuditView } from "@orvlet/shared";
import { offlineFeatureGroups } from "@orvlet/shared/offlineFeatureMatrix";
import { Button } from "@/components/ui/button.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

export function OfflineModeSettingsGroup() {
  const { settings, update } = useSettings();
  const systemService = useOptionalBaseWorkspaceServices()?.systemService ?? null;
  const [audit, setAudit] = useState<NetworkAuditView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const offline = settings?.offlineMode === true;

  const refresh = useCallback(async () => {
    if (typeof systemService?.getNetworkAudit !== "function") return;
    try {
      setAudit(await systemService.getNetworkAudit({ limit: 200 }));
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [systemService]);

  useEffect(() => {
    void refresh();
  }, [refresh, offline]);

  const save = (patch: { offlineMode?: boolean; networkAuditLog?: boolean }) =>
    update(patch).catch((cause: unknown) => logger.warn("[offline-mode] could not save the setting", cause));

  return (
    <SettingsSubsection
      title="Work offline"
      level="h2"
      description="Keep all app, agent, tool, and download traffic on this Mac."
    >
      <SwitchRow
        label="Block all outbound connections"
        description={
          offline
            ? "On. Cloud models, web tools, remote projects, downloads, and Engine LAN sharing are blocked until you turn this off; local models and servers on this Mac keep working."
            : "Blocks all network connections leaving this Mac (app, agents, commands, MCP servers, built-in browser, downloads, and Engine LAN sharing) while local models keep working. Also in the app menu (Work offline)."
        }
        checked={offline}
        testId="settings-offline-mode-switch"
        onChange={(checked) => void save({ offlineMode: checked })}
      />
      <SwitchRow
        label="Record every outbound connection"
        description="Blocked connections are always recorded. With this on, allowed ones are recorded too (host and port only)."
        checked={settings?.networkAuditLog === true}
        testId="settings-network-audit-switch"
        onChange={(checked) => void save({ networkAuditLog: checked })}
      />
      <div className="space-y-3 border-t border-border py-4" data-testid="settings-offline-features">
        <div className="text-ui-base font-semibold text-foreground">
          {offline ? "What works right now" : "What works when you work offline"}
        </div>
        {(["works", "unavailable"] as const).map((group) => (
          <div key={group} className="space-y-1.5">
            <p className="text-ui-sm font-medium text-foreground">
              {group === "works" ? "Works with a local model" : "Unavailable"}
            </p>
            <ul className="max-w-[70ch] list-disc space-y-1 pl-5 text-ui-base leading-6 text-foreground" data-testid={`settings-offline-features-${group}`}>
              {offlineFeatureGroups()[group].map((feature) => (
                <li key={feature.id} data-testid="settings-offline-feature" data-feature={feature.id}>
                  <span className="font-medium">{feature.name}</span>
                  <span className="text-ui-sm text-foreground-subtle">{` — ${feature.note}`}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      {typeof systemService?.getNetworkAudit === "function" ? (
        <div className="space-y-2 border-t border-border py-3" data-testid="settings-network-audit">
          <div className="flex items-center gap-2">
            <span className="text-ui-base font-medium text-foreground">Connection log</span>
            <Button type="button" variant="outline" size="sm" onClick={() => void refresh()}>
              Refresh
            </Button>
          </div>
          {error ? <p className="text-ui-sm text-foreground-subtle">{error}</p> : null}
          {audit && audit.entries.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">No connections recorded.</p>
          ) : null}
          {audit && audit.entries.length > 0 ? (
            <div className="max-h-72 overflow-auto">
              <table className="w-full text-left text-ui-sm">
                <thead className="text-foreground-subtle">
                  <tr>
                    <th className="py-1 pr-3 font-medium">Time</th>
                    <th className="py-1 pr-3 font-medium">Process</th>
                    <th className="py-1 pr-3 font-medium">Host</th>
                    <th className="py-1 pr-3 font-medium">Decision</th>
                  </tr>
                </thead>
                <tbody>
                  {audit.entries.map((entry, index) => (
                    <tr key={`${entry.time}-${index}`} className="border-t border-border/50" data-testid="settings-network-audit-row">
                      <td className="py-1 pr-3 tabular-nums">{new Date(entry.time).toLocaleString()}</td>
                      <td className="py-1 pr-3">{`${entry.process} (${entry.pid})`}</td>
                      <td className="py-1 pr-3" data-testid={entry.handoff ? "settings-network-audit-handoff" : entry.marketplace ? "settings-network-audit-marketplace" : undefined}>
                        {entry.handoff
                          ? `Conversation to ${entry.host} (${entry.handoff.location === "local" ? "this Mac" : entry.handoff.location === "agent" ? "external agent" : entry.handoff.location === "cloud" ? "cloud" : "location unknown"}): ${entry.handoff.includedMessages} message${entry.handoff.includedMessages === 1 ? "" : "s"}, ${entry.handoff.excludedPrivateMessages} private left out, ${entry.handoff.redactedSecrets} secret${entry.handoff.redactedSecrets === 1 ? "" : "s"} redacted`
                          : entry.marketplace
                            ? `Default marketplace ${entry.marketplace} (${entry.host}${entry.port !== undefined ? `:${entry.port}` : ""})`
                            : entry.port !== undefined
                              ? `${entry.host}:${entry.port}`
                              : entry.host}
                      </td>
                      <td className="py-1 pr-3">{entry.decision === "blocked" ? "Blocked" : "Allowed"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {audit ? (
            // The full data-folder path is in the tooltip; the row shows only the file name.
            <p className="truncate text-ui-sm text-foreground-subtle" title={audit.file}>
              Log file: <span className="font-mono">{audit.file.split(/[\\/]/u).pop() || audit.file}</span>
            </p>
          ) : null}
        </div>
      ) : null}
    </SettingsSubsection>
  );
}
