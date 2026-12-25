import { useState } from "react";
import { FILE_MENTION_MODES, FILE_MENTION_MODE_LABELS, normalizeFileMentionMode } from "@orvlet/shared/file-mention-mode";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";
import { logger } from "@/logger.js";

/** The accepted setting comes from the existing service; a failed write never changes the draft. */
export function PlainTextComposerSetting() {
  const { settings, loading, update } = useSettings();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <div>
      <SwitchRow
        label="Plain-text composer"
        description="Show references as literal text and remove composer styling. Attachments, mentions and send shortcuts remain available."
        checked={settings?.composerPlainText === true}
        disabled={loading || saving}
        testId="settings-plain-text-composer"
        onChange={async (composerPlainText) => {
          setSaving(true);
          setFailed(false);
          try {
            await update({ composerPlainText });
          } catch {
            logger.warn("[composer] could not save plain-text preference");
            setFailed(true);
          } finally {
            setSaving(false);
          }
        }}
      />
      <div className="flex items-center justify-between gap-4 px-4 py-2">
        <div>
          <div className="text-ui-base font-medium">File mention default</div>
          <div className="text-ui-sm text-foreground-subtle">
            How a new @file mention reaches the agent: the path only, the file contents (up to 30,000 characters), or a local summary (unavailable until a local text-generation model is wired in). You can change each mention in the composer.
          </div>
        </div>
        <Select
          value={normalizeFileMentionMode(settings?.fileMentionDefaultMode)}
          disabled={loading || saving}
          onValueChange={async (value) => {
            setSaving(true);
            setFailed(false);
            try {
              await update({ fileMentionDefaultMode: normalizeFileMentionMode(value) });
            } catch {
              logger.warn("[composer] could not save file mention default");
              setFailed(true);
            } finally {
              setSaving(false);
            }
          }}
        >
          <SelectTrigger aria-label="File mention default" className="w-56 shrink-0" data-testid="settings-file-mention-default">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {FILE_MENTION_MODES.map((mode) => (
              <SelectItem key={mode} value={mode} disabled={mode === "summary"}>
                {`${FILE_MENTION_MODE_LABELS[mode]}${mode === "summary" ? " (unavailable)" : ""}`}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {failed ? (
        <p role="alert" className="px-4 text-ui-sm text-destructive">
          Could not save the composer preference. Try again.
        </p>
      ) : null}
    </div>
  );
}
