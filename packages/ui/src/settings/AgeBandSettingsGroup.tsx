// Settings → Privacy & network → Age band (specs/age-band-row1530.md). The Host owns the local file
// and the gate; this group renders `ageBandView` verbatim — the band never appears without the
// "self-declared, not verified" status and the uncertainty copy.
import { useState } from "react";
import type { AgeBand } from "@orvlet/shared/age-band";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useAgeBand } from "@/hooks/useAgeBand.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

export function AgeBandSettingsGroup() {
  const { view, unavailable, error, declare, remove } = useAgeBand();
  const [draft, setDraft] = useState<AgeBand>("18-or-over");
  const [busy, setBusy] = useState(false);

  if (unavailable) return null;

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      logger.warn("[age-band] change failed", { error: message });
      toast(message, { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSubsection
      title="Age band"
      description="Optional. An age band you declare yourself, stored only on this Mac and used only by features marked age-sensitive. Orvlet never checks, infers or sends it anywhere."
    >
      {error ? <p className="px-4 py-2 text-ui-sm text-foreground-subtle">{error}</p> : null}
      {view ? (
        <div className="space-y-3 px-4 py-3" data-testid="settings-age-band">
          <p className="text-ui-base text-foreground">
            <span className="font-medium">{view.bandLabel}</span>
            {" — "}
            <span data-testid="settings-age-band-status">{view.statusCopy}</span>
          </p>
          <p className="text-ui-sm text-foreground-subtle">{view.uncertaintyCopy}</p>
          {view.state === "unset" ? (
            <p className="text-ui-sm text-foreground-subtle">
              Not set. Age-sensitive features see the named state “unset”, never an inferred band.
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Select value={draft} disabled={busy} onValueChange={(value) => setDraft(value as AgeBand)}>
              <SelectTrigger aria-label="Age band" className="w-48" data-testid="settings-age-band-select">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {view.options.map((option) => (
                  <SelectItem key={option.band} value={option.band}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void run(() => declare(draft))}
              data-testid="settings-age-band-declare"
            >
              {view.state === "declared" ? "Correct age band" : "Declare age band"}
            </Button>
            {view.canDelete ? (
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => void run(remove)}
                data-testid="settings-age-band-remove"
              >
                Remove
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </SettingsSubsection>
  );
}
