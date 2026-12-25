// Settings → General → Wake for scheduled tasks (specs/scheduled-tasks.md, "Waking the Mac"): the
// upcoming runs and the wakes Orvlet set. Only a click on Schedule wakes or Remove wakes asks macOS
// for an administrator password; nothing is asked in the background. macOS desktop only.
import { useCallback, useEffect, useState } from "react";
import { describeWakeSchedulerState, type WakeSchedulerState } from "@orvlet/shared/wake-scheduler";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export const TID_WAKE_SCHEDULE = "settings-wake-schedule";

function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
}

export function WakeSchedulerSettingsRow() {
  const platform = useOptionalPlatform();
  const [state, setState] = useState<WakeSchedulerState | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(() => {
    void platform
      ?.getWakeSchedulerState?.()
      .then(setState)
      .catch(() => setState(null));
  }, [platform]);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 5_000);
    return () => clearInterval(timer);
  }, [refresh]);

  const run = async (action: (() => Promise<WakeSchedulerState>) | undefined) => {
    if (!action) return;
    setBusy(true);
    try {
      setState(await action());
    } finally {
      setBusy(false);
    }
  };

  const shown: WakeSchedulerState = state ?? { supported: true, upcomingRuns: [], scheduledWakes: [] };
  return (
    <SettingsRow
      label="Wake for scheduled tasks"
      description={<span role="status">{describeWakeSchedulerState(shown, formatTime)}</span>}
      control={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {shown.scheduledWakes.length > 0 ? (
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void run(platform?.removeScheduledWakes?.bind(platform))}>
              Remove wakes
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy || shown.upcomingRuns.length === 0}
            data-testid={TID_WAKE_SCHEDULE}
            onClick={() => void run(platform?.scheduleWakeNow?.bind(platform))}
          >
            {busy ? "Waiting for macOS…" : "Schedule wakes"}
          </Button>
        </div>
      }
    />
  );
}
