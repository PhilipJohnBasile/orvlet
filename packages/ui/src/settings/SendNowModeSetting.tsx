/**
 * Send now: Interrupt or Join (specs/queued-prompts.md; ledger row 1661). Interrupt (the default)
 * stops the running turn; Join keeps its running commands and agents going in the background and
 * adds the message to the turn.
 */
import { useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { logger } from "@/logger.js";

const LABELS = {
  interrupt: "Interrupt the running turn",
  join: "Join: keep running work going",
} as const;

export function SendNowModeSetting() {
  const { settings, loading, update } = useSettings();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const value = settings?.orvletSendNowMode === "join" ? "join" : "interrupt";
  return (
    <div>
      <SettingsRow
        label="Send now"
        description="What Send now does while a turn is running. Join moves running commands and agents to Background tasks, where they keep their results, and adds your message to the turn; their results arrive later as notifications. Approvals and Stop work as usual."
        control={
          <Select
            value={value}
            disabled={loading || saving}
            onValueChange={async (next) => {
              setSaving(true);
              setFailed(false);
              try {
                await update({ orvletSendNowMode: next as keyof typeof LABELS });
              } catch {
                logger.warn("[composer] could not save the Send now preference");
                setFailed(true);
              } finally {
                setSaving(false);
              }
            }}
          >
            <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Send now" data-testid="settings-send-now-mode">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(LABELS) as Array<keyof typeof LABELS>).map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {LABELS[mode]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      {failed ? (
        <p role="alert" className="px-4 text-ui-sm text-destructive">
          Could not save the Send now preference. Try again.
        </p>
      ) : null}
    </div>
  );
}
