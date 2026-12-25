// "Capture screen region" in the composer's add menu (row 1844): the user drags a rectangle on the
// screen and the PNG is attached, so the agent can act on the exact button or field shown.
import { useMemo, type ReactNode } from "react";
import { CropIcon } from "lucide-react";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { screenRegionAttachment } from "@/lib/screenRegionAttach.js";
import { logger } from "@/logger.js";

export interface ComposerAddAction {
  id: string;
  label: string;
  icon: ReactNode;
  menuItemTestId: string;
  onSelect: () => void;
}

export function useScreenRegionAddAction(attach: (file: File) => void): ComposerAddAction[] {
  const platform = useOptionalPlatform();
  const { intl } = useOrvletIntl();
  const capture = platform?.captureScreenRegion?.bind(platform);
  const openSettings = platform?.openComputerUsePermissionSettings?.bind(platform);
  return useMemo(() => {
    if (!capture) return [];
    return [
      {
        id: "capture-screen-region",
        label: intl.formatMessage({ id: "chat.composer.captureScreenRegion" }),
        icon: <CropIcon className="size-4 shrink-0" />,
        menuItemTestId: "v4-composer-capture-region",
        onSelect: () => {
          void capture()
            .then((result) => {
              const outcome = screenRegionAttachment(result);
              if (outcome.kind === "attached") attach(outcome.file);
              else if (outcome.kind === "failed") {
                toast(outcome.message, {
                  variant: "warning",
                  dedupeKey: "screen-region",
                  durationMs: 10_000,
                  ...(outcome.offerPermissionSettings && openSettings
                    ? { actionLabel: "Open System Settings", onAction: () => void openSettings("screenRecording") }
                    : {}),
                });
              }
            })
            .catch((error: unknown) => logger.warn("[screen-region] capture failed", error));
        },
      },
    ];
  }, [attach, capture, intl, openSettings]);
}
