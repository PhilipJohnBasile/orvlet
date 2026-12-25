// Settings → Remote control → "Remote environment limit" (specs/remote-environments-dialog.md,
// "Environment limit", rows 3030 and 3076): a local operator cap on linked remote machines. There is
// no account or plan; the field is empty by default, which means the default limit of 100, and an administrator can set the same
// key in the managed policy file.
import { useEffect, useState } from "react";
import { DEFAULT_MAX_REMOTE_ENVIRONMENTS, MAX_REMOTE_ENVIRONMENTS_UPPER_BOUND, normalizeMaxRemoteEnvironments } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export function RemoteEnvironmentLimitSubsection() {
  const { settings, update } = useSettings();
  const stored = normalizeMaxRemoteEnvironments(settings?.maxRemoteEnvironments);
  const [text, setText] = useState(stored === null ? "" : String(stored));
  const [saving, setSaving] = useState(false);
  useEffect(() => setText(stored === null ? "" : String(stored)), [stored]);
  const trimmed = text.trim();
  const parsed = trimmed === "" ? null : Number(trimmed);
  const error =
    trimmed === "" || normalizeMaxRemoteEnvironments(parsed) !== null
      ? null
      : `Enter a whole number from 1 to ${MAX_REMOTE_ENVIRONMENTS_UPPER_BOUND}, or leave it empty for the default (${DEFAULT_MAX_REMOTE_ENVIRONMENTS}).`;
  const dirty = (parsed ?? null) !== stored;

  const save = async () => {
    setSaving(true);
    try {
      await update({ maxRemoteEnvironments: parsed });
      toast(parsed === null ? `Back to the default: at most ${DEFAULT_MAX_REMOTE_ENVIRONMENTS} remote machines can be linked.` : `At most ${parsed} remote ${parsed === 1 ? "machine" : "machines"} can be linked.`);
    } catch (saveError) {
      toast(getErrorMessage(saveError), { variant: "warning" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsSubsection
      title="Remote environment limit"
      description="Your own cap on how many remote machines (SSH, WSL, container or tunnel environments) this Orvlet links. Empty means the default of 100. Machines you already linked stay linked and keep working when you lower it; the cap is checked only when you add a new machine. Phones and browsers paired for remote control do not count. This is a local setting, not an account or plan limit."
    >
      <SettingsRow
        label="Maximum remote machines"
        description={error ?? "Whole number from 1 to 1000. Empty means the default of 100."}
        control={
          <div className="flex items-center gap-2">
            <Input
              aria-label="Maximum remote machines"
              className="w-28"
              inputMode="numeric"
              value={text}
              placeholder={`Default: ${DEFAULT_MAX_REMOTE_ENVIRONMENTS}`}
              data-testid="settings-max-remote-environments"
              onChange={(event) => setText(event.target.value)}
            />
            <Button
              type="button"
              size="sm"
              disabled={saving || !dirty || Boolean(error)}
              data-testid="settings-max-remote-environments-save"
              onClick={() => void save()}
            >
              Save
            </Button>
          </div>
        }
      />
    </SettingsSubsection>
  );
}
