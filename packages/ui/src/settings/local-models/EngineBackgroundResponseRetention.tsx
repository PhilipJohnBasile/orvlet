import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

const DEFAULT_SECONDS = 86_400;
const MIN_SECONDS = 60;
const MAX_SECONDS = 604_800;

export function EngineBackgroundResponseRetention() {
  const { settings, update } = useSettings();
  const saved = settings?.orvletEngineBackgroundResponseTTLSeconds ?? DEFAULT_SECONDS;
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const value = draft ?? String(saved);
  const seconds = Number(value);
  const valid = /^\d+$/u.test(value) && seconds >= MIN_SECONDS && seconds <= MAX_SECONDS;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!settings || !valid || seconds === saved || saving) return;
    setSaving(true);
    setError(false);
    try {
      await update({ orvletEngineBackgroundResponseTTLSeconds: seconds });
      setDraft(undefined);
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsRow
      label="Background response retention"
      description="Seconds before a new background response expires. Enter 60 to 604,800. The default is 86,400 (24 hours). Applies the next time the engine starts."
      control={
        <form className="flex items-center gap-2" onSubmit={(event) => void save(event)}>
          <Input
            aria-label="Background response retention in seconds"
            aria-invalid={!valid}
            className="w-32"
            inputMode="numeric"
            value={value}
            onChange={(event) => setDraft(event.currentTarget.value)}
            disabled={!settings || saving}
          />
          <Button size="sm" type="submit" disabled={!settings || !valid || saving || seconds === saved}>
            {saving ? "Saving…" : "Save"}
          </Button>
        </form>
      }
      detail={
        error
          ? <p role="alert" className="text-ui-sm text-destructive">Could not save background response retention.</p>
          : !valid
            ? <p className="text-ui-sm text-destructive">Enter a whole number between 60 and 604,800.</p>
            : undefined
      }
    />
  );
}
