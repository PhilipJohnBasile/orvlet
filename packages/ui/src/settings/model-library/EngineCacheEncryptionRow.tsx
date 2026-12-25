/**
 * Settings → Model library → Encrypt saved prompt caches (specs/orvlet-engine-cache-and-reasoning.md,
 * "Encrypted cold snapshots"). Desktop only: the key is kept by Main with the macOS Keychain; this row
 * sees a status (key id, never the key) and can replace the key. It makes no claim about active memory.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { OrvletPromptCacheEncryptionStatus } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";
import { describe } from "@/settings/local-models/localModelsShared.js";

export function EngineCacheEncryptionRow() {
  const platform = useOptionalPlatform();
  const { settings, loading, update } = useSettings();
  const { intl } = useOrvletIntl();
  const enabled = settings?.orvletPromptCacheEncryption === true;
  const [status, setStatus] = useState<OrvletPromptCacheEncryptionStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const busyRef = useRef(false);

  const refresh = useCallback(async () => {
    if (!platform?.getOrvletPromptCacheEncryption) return;
    try {
      setStatus(await platform.getOrvletPromptCacheEncryption());
    } catch (error) {
      logger.warn("[ModelLibrary] Reading the prompt-cache encryption status failed", error);
    }
  }, [platform]);

  useEffect(() => {
    void refresh();
  }, [refresh, enabled]);

  const run = async (work: () => Promise<unknown>, success: string | null) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setNotice(null);
    try {
      await work();
      if (success) setNotice(success);
    } catch (error) {
      logger.warn("[ModelLibrary] Updating prompt-cache encryption failed", error);
      setNotice(intl.formatMessage({ id: "settings.modelLibrary.promptCacheEncryptionError" }, { error: describe(error) }));
    } finally {
      busyRef.current = false;
      setBusy(false);
      void refresh();
    }
  };

  if (!platform?.getOrvletPromptCacheEncryption) return null;
  return (
    <div className="space-y-2" data-testid="engine-prompt-cache-encryption">
      <SwitchRow
        label={intl.formatMessage({ id: "settings.modelLibrary.promptCacheEncryption" })}
        description={intl.formatMessage({ id: "settings.modelLibrary.promptCacheEncryptionDescription" })}
        checked={enabled}
        disabled={!settings || loading || busy || (!enabled && status?.osEncryptionAvailable === false)}
        onChange={(checked) => void run(() => update({ orvletPromptCacheEncryption: checked }), null)}
        testId="engine-prompt-cache-encryption-switch"
      />
      {enabled && status ? (
        <div className="flex flex-wrap items-center justify-between gap-2 px-4">
          <p className="text-ui-sm text-foreground-subtle" role="status" data-testid="engine-prompt-cache-encryption-status">
            {status.error ?? (status.keyId ? intl.formatMessage({ id: "settings.modelLibrary.promptCacheEncryptionKey" }, { keyId: status.keyId }) : "")}
          </p>
          {platform.rotateOrvletPromptCacheKey ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || !status.osEncryptionAvailable}
              onClick={() =>
                void run(
                  () => platform.rotateOrvletPromptCacheKey!(),
                  intl.formatMessage({ id: "settings.modelLibrary.promptCacheEncryptionReplaced" }),
                )
              }
              data-testid="engine-prompt-cache-encryption-replace-key"
            >
              {intl.formatMessage({ id: "settings.modelLibrary.promptCacheEncryptionReplaceKey" })}
            </Button>
          ) : null}
        </div>
      ) : null}
      {notice ? (
        <p className="px-4 text-ui-sm text-foreground-subtle" role="status" data-testid="engine-prompt-cache-encryption-notice">
          {notice}
        </p>
      ) : null}
    </div>
  );
}
