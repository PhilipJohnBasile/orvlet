// Explicit per-user setup for the Office.js task pane (specs/office-addin-v153-row761.md).
import { useState } from "react";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { toast } from "@/components/ui/toast.js";

export function OfficeAddinSetupButton({ localWorkspace }: { localWorkspace: boolean }) {
  const platform = useOptionalPlatform();
  const [busy, setBusy] = useState(false);
  if (!localWorkspace || !platform?.setupOfficeAddin) return null;

  const setup = async () => {
    setBusy(true);
    try {
      const result = await platform.setupOfficeAddin?.();
      if (!result) return;
      if (!result.ok) {
        toast(result.problem, { variant: "warning" });
        return;
      }
      toast(
        `Orvlet was added to ${result.installedApps.join(", ")}. Trust the localhost certificate in Keychain Access, then restart Office. The certificate is at ${result.certificatePath}.`,
        { variant: "info" },
      );
    } catch {
      toast("Orvlet could not set up its Office add-in.", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col items-start gap-1">
      <Button
        size="xs"
        variant="ghost"
        data-testid="setup-office-addin"
        disabled={busy}
        onClick={() => void setup()}
      >
        {busy ? "Setting up Office add-in…" : "Set up Orvlet add-in"}
      </Button>
      <p className="pl-1 text-ui-xs text-foreground-subtle">
        Office loads Microsoft's Office.js library when the pane opens. Trust the local certificate
        yourself; Orvlet will not change Keychain trust.
      </p>
    </div>
  );
}
