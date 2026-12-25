import { useState } from "react";
import { useSettings } from "@/hooks/useSettingService.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";
import { logger } from "@/logger.js";

/** Row 1914: typing :name: in the composer inserts the emoji; a failed write never changes the draft. */
export function EmojiShortcodesSetting() {
  const { settings, loading, update } = useSettings();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <div>
      <SwitchRow
        label="Emoji shortcodes"
        description="Typing :heart: in the composer inserts the emoji, and a partial shortcode such as :he shows suggestions."
        checked={settings?.composerEmojiShortcodes !== false}
        disabled={loading || saving}
        testId="settings-emoji-shortcodes"
        onChange={async (composerEmojiShortcodes) => {
          setSaving(true);
          setFailed(false);
          try {
            await update({ composerEmojiShortcodes });
          } catch {
            logger.warn("[composer] could not save emoji shortcode preference");
            setFailed(true);
          } finally {
            setSaving(false);
          }
        }}
      />
      {failed ? (
        <p role="alert" className="px-4 text-ui-sm text-destructive">
          Could not save the emoji shortcode preference. Try again.
        </p>
      ) : null}
    </div>
  );
}
