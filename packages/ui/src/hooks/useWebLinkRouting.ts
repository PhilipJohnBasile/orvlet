// Opens web links from conversations by the link-routing setting (specs/browser-use.md,
// "Opening links from conversations").
import { useCallback, useRef } from "react";
import { openWebLinkWithRouting, type WebLinkOpened } from "@/browser-use/webLinkRouting.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { useConfirmDialogStore } from "@/store/confirmDialogStore.js";
import { useOptionalPlatform } from "./usePlatform.js";
import { useOptionalSettingsSnapshot, useOptionalSettingsUpdate } from "./useSettingService.js";

/**
 * Returns `open(url, { forceExternal?, forceInApp? })`. `onOpenInAppBrowser` opens the built-in
 * browser; without it (or without a desktop platform) links open in a new browser tab.
 */
export function useWebLinkRouting(onOpenInAppBrowser?: (url: string) => void) {
  const platform = useOptionalPlatform();
  const settings = useOptionalSettingsSnapshot();
  const updateSettings = useOptionalSettingsUpdate();
  const requestChoice = useConfirmDialogStore((state) => state.requestChoice);
  const { intl } = useOrvletIntl();
  // The latest snapshot, so a choice remembered a moment ago is seen by the next click.
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  return useCallback(
    (url: string, options: { forceExternal?: boolean; forceInApp?: boolean } = {}): Promise<WebLinkOpened> => {
      const openExternal = (target: string) => {
        if (platform) {
          platform.openExternal(target);
          return;
        }
        window.open(target, "_blank", "noopener,noreferrer");
      };
      return openWebLinkWithRouting(url, options, {
        // Without a desktop platform there is no built-in browser to route to.
        settings: platform ? settingsRef.current : null,
        openInApp: (target) => (onOpenInAppBrowser ? onOpenInAppBrowser(target) : openExternal(target)),
        openExternal,
        requestChoice,
        saveHosts: (hosts) => updateSettings({ browserLinkRoutingHosts: hosts }),
        formatMessage: (id, values) => intl.formatMessage({ id }, values),
        onSaveError: (error) =>
          logger.warn("[link-routing] remembering the host choice failed", {
            error: error instanceof Error ? error.message : String(error),
          }),
      });
    },
    [intl, onOpenInAppBrowser, platform, requestChoice, updateSettings],
  );
}
