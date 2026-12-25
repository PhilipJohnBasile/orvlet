/**
 * Settings → Models: reopens the memory-fitted first-model card (row 2377, first-run rank 24,
 * specs/onboarding.md). It asks for the "model" entry, so it lands on the Your Mac card directly.
 */
import { Button } from "@/components/ui/button.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { useOrvletStore } from "@/store/StoreProvider.js";

export function ReopenModelSetupCard() {
  const requestOnboardingDialog = useOrvletStore((state) => state.requestOnboardingDialog);
  return (
    <SettingsGroupCard>
      <SettingsRow
        label="First-run model setup"
        description="Reopen the first local model card, sized for this Mac's memory and free disk space."
        control={
          <Button type="button" size="sm" variant="outline" onClick={() => requestOnboardingDialog("model")} data-testid="reopen-model-setup">
            Set up a local model…
          </Button>
        }
      />
    </SettingsGroupCard>
  );
}
