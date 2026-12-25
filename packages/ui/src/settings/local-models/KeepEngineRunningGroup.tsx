// Settings → Local models → Keep the Orvlet Engine running after Orvlet quits
// (specs/persistent-provider-hosts.md) and keep external agents running (specs/external-agents.md).
// Off by default, bounded by "Stop after", with End all.
import { useCallback, useState } from "react";
import { toast } from "@/components/ui/toast.js";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsSegmentedTabs } from "@/settings/SettingsSegmentedTabs.js";

type IdleMinutes = "10" | "30" | "120" | "480";
const IDLE_ITEMS: ReadonlyArray<{ label: string; value: IdleMinutes }> = [
  { label: "10 min", value: "10" },
  { label: "30 min", value: "30" },
  { label: "2 h", value: "120" },
  { label: "8 h", value: "480" },
];

export function KeepEngineRunningGroup() {
  const platform = useOptionalPlatform();
  const { settings, update } = useSettings();
  const [ending, setEnding] = useState(false);
  const enabled = settings?.orvletEngineKeepRunning === true;
  const keepAgents = settings?.externalAgentsKeepRunning === true;
  const idle = String(settings?.orvletEngineKeepRunningIdleMinutes ?? 30) as IdleMinutes;

  const save = useCallback(
    async (patch: {
      orvletEngineKeepRunning?: boolean;
      orvletEngineKeepRunningIdleMinutes?: number;
      externalAgentsKeepRunning?: boolean;
    }) => {
      try {
        await update(patch);
        platform?.syncAppSettings?.(patch);
      } catch (error) {
        logger.warn("[settings] saving keep-running failed", { error: String(error) });
        toast("The setting could not be saved.", { variant: "warning" });
      }
    },
    [platform, update],
  );

  const endAll = useCallback(async () => {
    const run = platform?.endAllProviderHosts;
    if (!run) return;
    setEnding(true);
    try {
      const { ended, agentsStillRunning } = await run();
      if (agentsStillRunning > 0) {
        toast(
          `${agentsStillRunning} kept external ${agentsStillRunning === 1 ? "agent is" : "agents are"} still running. Try End all again.`,
          { variant: "warning" },
        );
      } else {
        toast(ended > 0 ? `Ended ${ended} kept ${ended === 1 ? "process" : "processes"}.` : "Nothing kept was running.");
      }
    } catch (error) {
      logger.warn("[settings] End all failed", { error: String(error) });
      toast("The kept engine could not be ended.", { variant: "warning" });
    } finally {
      setEnding(false);
    }
  }, [platform]);

  if (!platform?.endAllProviderHosts) return null;
  return (
    <SettingsSubsection
      title="Keep running after quit"
      description="Keeps a loaded model in memory across a restart of Orvlet. The engine stays visible in Activity Monitor and stops by itself after the time below without Orvlet."
    >
      <SwitchRow
        label="Keep the Orvlet Engine running after Orvlet quits"
        description="Off by default. Turning it off takes effect at the next quit; End all stops a kept engine now."
        checked={enabled}
        testId="settings-engine-keep-running"
        onChange={(next) => save({ orvletEngineKeepRunning: next })}
      />
      {enabled ? (
        <SettingsRow
          label="Stop after"
          description="Without Orvlet attached for this long, the kept engine ends itself."
          control={
            <SettingsSegmentedTabs
              items={IDLE_ITEMS}
              value={idle}
              onValueChange={(next) => void save({ orvletEngineKeepRunningIdleMinutes: Number(next) })}
            />
          }
        />
      ) : null}
      <SwitchRow
        label="Keep external agents running after quit"
        description="External coding agents (ACP) keep running without Orvlet, so the next start continues without starting them again. A kept agent ends by itself after 30 minutes without Orvlet; it never gets approvals while Orvlet is closed."
        checked={keepAgents}
        testId="settings-external-agents-keep-running"
        onChange={(next) => save({ externalAgentsKeepRunning: next })}
      />
      <SettingsRow
        label="End all"
        description="Ends every kept engine and kept external agent of this data folder, including ones in use now."
        control={
          <Button variant="outline" size="lg" disabled={ending} onClick={() => void endAll()} data-testid="settings-engine-end-all">
            {ending ? "Ending…" : "End all"}
          </Button>
        }
      />
    </SettingsSubsection>
  );
}
