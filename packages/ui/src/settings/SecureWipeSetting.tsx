// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

export const TID_SETTINGS_SECURE_WIPE_SWITCH = "settings-secure-wipe-switch";

/**
 * Settings → Data & storage → Deleting chats: "Secure wipe on delete" (`secureWipeOnDelete`, off by default).
 * Off: deleting a chat saves it as a task bundle in the Trash first and a reverted agent-created file moves to
 * the Trash. On: no Trash copy, the history is wiped (specs/recoverable-deletes.md, specs/task-history-deletion.md).
 */
export function SecureWipeSetting() {
  const { intl } = useOrvletIntl();
  const { settings, update } = useSettings();
  const enabled = settings?.secureWipeOnDelete === true;

  const save = async (checked: boolean) => {
    try {
      await update({ secureWipeOnDelete: checked });
    } catch (error) {
      logger.warn("[secure-wipe] settings update failed", error);
      toast("Could not save the secure wipe setting.", { variant: "warning" });
    }
  };

  return (
    <SettingsSubsection title={intl.formatMessage({ id: "settings.dataStorage.secureWipeTitle" })}>
      <SwitchRow
        label={intl.formatMessage({ id: "settings.dataStorage.secureWipeLabel" })}
        description={intl.formatMessage({ id: "settings.dataStorage.secureWipeDescription" })}
        checked={enabled}
        disabled={!settings}
        testId={TID_SETTINGS_SECURE_WIPE_SWITCH}
        onChange={save}
      />
    </SettingsSubsection>
  );
}
