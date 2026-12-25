/**
 * Compact idle tasks before their prompt cache expires (specs/prompt-cache-idle.md; ledger row
 * 1646): off by default; applies to providers with a prompt cache (Anthropic and OpenAI APIs with
 * the user's own key). Local engines are never compacted for this.
 */
import { useEffect, useState } from "react";
import {
  IDLE_CACHE_COMPACTION_MAX_TOKENS,
  IDLE_CACHE_COMPACTION_MIN_TOKENS,
  normalizeIdleCacheCompaction,
} from "@orvlet/shared/prompt-cache-idle";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export function IdleCacheCompactionSetting() {
  const { settings, update } = useSettings();
  const current = normalizeIdleCacheCompaction(settings?.idleCacheCompaction);
  const [draft, setDraft] = useState(String(current.minTokens));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => setDraft(String(current.minTokens)), [current.minTokens]);
  const save = async (next: { enabled: boolean; minTokens: number }) => {
    setSaving(true);
    setError(null);
    try {
      await update({ idleCacheCompaction: next });
    } catch (saveError) {
      setError(`Could not save idle compaction: ${getErrorMessage(saveError)}`);
    } finally {
      setSaving(false);
    }
  };
  const parsedMin = Number(draft.trim());
  const minValid =
    Number.isInteger(parsedMin) && parsedMin >= IDLE_CACHE_COMPACTION_MIN_TOKENS && parsedMin <= IDLE_CACHE_COMPACTION_MAX_TOKENS;
  return (
    <div data-testid="idle-cache-compaction-setting">
      <SettingsRow
        label="Compact idle tasks before the prompt cache expires"
        description="For providers with a prompt cache (your own Anthropic or OpenAI key): when a long task is idle, Orvlet summarizes it shortly before the provider's cache of its last request runs out, so your next message does not resend the whole prompt uncached. It never runs while a turn or an approval is pending, and the transcript shows the compaction."
        control={
          <Switch
            checked={current.enabled}
            disabled={!settings || saving}
            aria-label="Compact idle tasks before the prompt cache expires"
            data-testid="idle-cache-compaction-switch"
            onCheckedChange={(enabled) => void save({ ...current, enabled })}
          />
        }
      />
      {current.enabled ? (
        <SettingsRow
          label="Only tasks with at least (tokens)"
          description="Smaller tasks are cheap to resend and are left alone."
          control={
            <Input
              size="lg"
              className="w-32"
              inputMode="numeric"
              value={draft}
              aria-invalid={!minValid}
              aria-label="Minimum task size for idle compaction"
              onChange={(event) => setDraft(event.target.value)}
              onBlur={() => {
                if (minValid && parsedMin !== current.minTokens) void save({ ...current, minTokens: parsedMin });
              }}
            />
          }
        />
      ) : null}
      {error ? <p className="px-4 text-ui-base text-destructive">{error}</p> : null}
    </div>
  );
}
