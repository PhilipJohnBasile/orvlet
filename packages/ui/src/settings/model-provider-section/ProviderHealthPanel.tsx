// Providers page: health of every provider, a Refresh that re-checks them, the interval and opt-in settings, the
// connection log, and agent update notices (row 3200; specs/provider-neutral-models.md "Provider health").
import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronRightIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useExternalAgentCatalog } from "@/external-agents/useExternalAgentCatalog.js";
import { useProviderHealth } from "@/hooks/useProviderHealth.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { isNewerVersion, PROVIDER_HEALTH_INTERVAL_CHOICES, registryVersionFor, type ProviderHealthEntry } from "@/lib/providerHealth.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsSegmentedTabs } from "@/settings/SettingsSegmentedTabs.js";
import { useProviderHealthStore, type AgentUpdateNotice } from "@/store/providerHealthStore.js";

const STATE_LABEL: Record<ProviderHealthEntry["state"], string> = {
  ok: "Reachable",
  unauthorized: "Sign-in needed",
  unreachable: "Not reachable",
  incomplete: "Setup incomplete",
  unsupported: "No model listing",
  failed: "Check failed",
};

const time = (at: number) => new Date(at).toLocaleTimeString();

export function ProviderHealthPanel({ workspacePath }: { workspacePath?: string }) {
  const { settings, update } = useSettings();
  const { checkAll } = useProviderHealth();
  const catalog = useExternalAgentCatalog({ workspacePath: workspacePath ?? null, loadOnMount: true });
  const entryMap = useProviderHealthStore((state) => state.entries);
  const entries = useMemo(() => Object.values(entryMap), [entryMap]);
  const log = useProviderHealthStore((state) => state.log);
  const checking = useProviderHealthStore((state) => state.checking);
  const updates = useProviderHealthStore((state) => state.updates);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [pendingUpdate, setPendingUpdate] = useState<string | null>(null);
  const [updateOutcome, setUpdateOutcome] = useState<string | null>(null);
  // The switch is read from what the user just chose until the saved setting catches up (Refresh right after the switch must see it).
  const [chosenOptIn, setChosenOptIn] = useState<boolean | null>(null);
  const savedOptIn = settings?.providerUpdateChecks === true;
  useEffect(() => { if (chosenOptIn !== null && chosenOptIn === savedOptIn) setChosenOptIn(null); }, [chosenOptIn, savedOptIn]);
  const updateChecksOn = chosenOptIn ?? savedOptIn;
  const [updateSummary, setUpdateSummary] = useState<string | null>(null);
  const minutes = String(settings?.providerHealthIntervalMinutes ?? 0);

  const refresh = useCallback(async () => {
    setUpdateError(null);
    await checkAll("manual");
    // The update check is a separate opt-in and one public registry request, made only here.
    if (!updateChecksOn) {
      useProviderHealthStore.getState().setUpdates([]);
      return;
    }
    try {
      // The list is the value `refresh` read, not render-time state: the first Refresh of a visit builds notices too.
      const [read, registry] = await Promise.all([catalog.refresh(), catalog.fetchRegistry()]);
      const list = (read ?? catalog.result)?.agents ?? [];
      const notices: AgentUpdateNotice[] = [];
      let compared = 0;
      for (const agent of list) {
        if (!agent.installed || !agent.updateCommand) continue;
        const latest = registryVersionFor(agent, registry.agents);
        if (!latest) continue;
        const installed = await catalog.getAgentVersion(agent.id).catch(() => undefined);
        compared += 1;
        if (isNewerVersion(installed, latest)) notices.push({ agentId: agent.id, title: agent.title, installed: installed ?? "", latest, command: agent.updateCommand });
      }
      useProviderHealthStore.getState().setUpdates(notices);
      setUpdateSummary(`Update check: ${list.length} agents listed, ${compared} compared with the registry (${registry.agents.length} entries), ${notices.length} with a newer version.`);
    } catch (error) {
      logger.warn("[provider-health] update check failed", error);
      setUpdateError(error instanceof Error ? error.message : "The update check failed.");
    }
  }, [catalog, checkAll, updateChecksOn]);

  const save = (patch: Parameters<typeof update>[0]) => void update(patch).catch((error) => logger.warn("[provider-health] saving a setting failed", error));

  return (
    <SettingsSubsection title="Provider health" description="Checks ask each provider for its model list. Nothing is checked in the background unless you choose an interval below.">
      <SettingsRow
        label="Check providers now"
        description="Re-checks every enabled provider, local and cloud, once. Each check is listed in the connection log."
        control={<Button data-testid="provider-health-refresh" variant="outline" size="default" disabled={checking} onClick={() => void refresh()}>{checking ? "Checking…" : "Refresh"}</Button>}
      />
      <SettingsRow
        label="Re-check local providers every"
        description="Providers on this Mac (loopback or on device) are re-checked on this interval. Off by default."
        control={
          <span data-testid="provider-health-interval">
            <SettingsSegmentedTabs
              items={PROVIDER_HEALTH_INTERVAL_CHOICES.map((value) => ({ label: value === 0 ? "Off" : `${value} min`, value: String(value) }))}
              value={minutes}
              onValueChange={(next) => save({ providerHealthIntervalMinutes: Number(next) as 0 | 5 | 15 | 30 | 60 })}
            />
          </span>
        }
      />
      <SwitchRow
        label="Include cloud providers in the interval"
        description="Off by default: a cloud provider is contacted only when you press Refresh. When on, each interval check is a visible connection-log entry and is never retried."
        checked={settings?.providerHealthCloudChecks === true}
        testId="provider-health-cloud-checks"
        onChange={(checked) => save({ providerHealthCloudChecks: checked })}
      />
      <SwitchRow
        label="Look for coding-agent updates on Refresh"
        description="Off by default. When on, Refresh also asks the public ACP Registry once for current agent versions and compares them with the installed ones. Nothing is installed without your approval."
        checked={updateChecksOn}
        testId="provider-update-checks"
        onChange={(checked) => { setChosenOptIn(checked); save({ providerUpdateChecks: checked }); }}
      />
      {entries.length > 0 ? (
        <ul className="space-y-1 px-3 py-2" data-testid="provider-health-list" aria-label="Provider health">
          {entries.map((entry) => (
            <li key={entry.providerId} data-provider-health={entry.state} data-provider-id={entry.providerId} className="flex flex-wrap items-baseline gap-x-2 text-ui-sm">
              <span className="font-medium">{entry.name}</span>
              <span className={entry.state === "ok" ? "text-success" : "text-warning"}>{STATE_LABEL[entry.state]}</span>
              <span className="text-foreground-subtle">{entry.local ? "local" : "cloud"} · {time(entry.checkedAt)} · {entry.reason}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {updates.map((notice) => (
        <SettingsRow
          key={notice.agentId}
          label={`${notice.title} ${notice.latest} is available`}
          description={pendingUpdate === notice.agentId ? `Approve running exactly: ${notice.command}` : `Installed ${notice.installed || "unknown"}. The agent's own update command runs only after you approve it.`}
          control={
            pendingUpdate === notice.agentId ? (
              <span className="flex gap-2">
                <Button size="sm" data-testid="provider-update-approve" onClick={() => {
                  setPendingUpdate(null);
                  void catalog.updateAgent(notice.agentId, notice.command).then((outcome) => setUpdateOutcome(outcome.ok ? `${notice.title} updated.` : `${notice.title} update failed: ${outcome.output.slice(0, 200)}`), (error: unknown) => setUpdateOutcome(error instanceof Error ? error.message : "The update failed."));
                }}>Run update</Button>
                <Button size="sm" variant="ghost" onClick={() => setPendingUpdate(null)}>Cancel</Button>
              </span>
            ) : (
              <Button size="sm" data-testid="provider-update-now" onClick={() => setPendingUpdate(notice.agentId)}>Update now</Button>
            )
          }
        />
      ))}
      {updateSummary && updateChecksOn ? <p role="status" data-testid="provider-update-summary" className="px-3 py-1 text-ui-sm text-foreground-subtle">{updateSummary}</p> : null}
      {updateError ? <p role="alert" className="px-3 py-2 text-ui-sm text-destructive">{updateError}</p> : null}
      {updateOutcome ? <p role="status" className="px-3 py-2 text-ui-sm">{updateOutcome}</p> : null}
      <details className="group border-t border-border py-2.5" data-testid="provider-connection-log">
        <summary className="flex cursor-pointer list-none items-center gap-1.5 text-ui-sm font-medium text-foreground-subtle hover:text-foreground [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon className="size-3.5 transition-transform group-open:rotate-90" aria-hidden="true" />
          <span>Connection log ({log.length})</span>
        </summary>
        <ul className="mt-2 space-y-1 pl-5 text-ui-sm text-foreground-subtle">
          {log.length === 0 ? <li>No checks yet.</li> : log.map((entry, index) => (
            <li key={`${entry.at}-${index}`}>{time(entry.at)} · {entry.origin} · {entry.local ? "local" : "cloud"} · {entry.name}: {entry.outcome}</li>
          ))}
        </ul>
      </details>
    </SettingsSubsection>
  );
}
