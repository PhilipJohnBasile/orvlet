import { useState } from "react";
import { AppWindowIcon, Loader2Icon } from "lucide-react";
import type { LocalRuntimeApp } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { describe } from "./localModelsShared.js";

/** "Open <app>" for a runtime whose macOS app is installed; callers render it only for installed apps. */
export function OpenRuntimeAppButton({
  app,
  onError,
}: {
  app: LocalRuntimeApp;
  onError: (message: string) => void;
}) {
  const { providerSettingsService } = useServices();
  const [opening, setOpening] = useState(false);
  const open = async () => {
    setOpening(true);
    try {
      await providerSettingsService.openLocalRuntimeApp(app.templateId);
    } catch (error) {
      logger.error("[OpenRuntimeAppButton] Opening the runtime app failed", error);
      onError(`Could not open ${app.name}: ${describe(error)}`);
    } finally {
      setOpening(false);
    }
  };
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={opening}
      data-testid={`local-runtime-open-app-${app.templateId}`}
      onClick={() => void open()}
    >
      {opening ? (
        <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" />
      ) : (
        <AppWindowIcon data-icon="inline-start" aria-hidden="true" />
      )}
      Open {app.name}
    </Button>
  );
}
