import { useState } from "react";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";

/** The provider setup action consumes only the two already-validated display/configuration fields it needs. */
type DiscoveredEngineTarget = { displayName: string; baseUrl: string };

/** Add a user-confirmed provider setup action for one untrusted Bonjour announcement. */
export function EngineDiscoveredProviderSetup({ peer }: { peer: DiscoveredEngineTarget }) {
  const { providerSettingsService } = useServices();
  const { locale } = useOrvletIntl();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const setUp = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const created = await providerSettingsService.createPersonalProvider({
        templateId: "local-openai-compatible",
        providerName: peer.displayName,
        locale,
        initialConfig: { api: { baseUrl: peer.baseUrl } },
      });
      setPendingSettingsSectionIntent("modelProvider", { modelProviderId: created.providerId });
    } catch {
      setError(
        "Orvlet could not prepare this provider. Your saved provider settings were not confirmed.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-w-0 flex-1 space-y-2">
      <p className="text-ui-xs text-foreground-subtle">
        This Bonjour announcement is not verified. Setting up the provider does not contact the
        device. Obtain its LAN key from the device owner and enter it in provider settings.
      </p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy}
        data-testid="engine-peer-set-up-provider"
        onClick={() => void setUp()}
      >
        {busy ? "Preparing provider…" : "Set up provider"}
      </Button>
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
