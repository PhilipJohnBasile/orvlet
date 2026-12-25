// Chat banner for a provider that the last health check found unavailable (row 3200): names the provider, gives the
// reason and offers the fix. Shown only from a recorded check; it never starts one by itself.
import { Button } from "@/components/ui/button.js";
import { useProviderHealth } from "@/hooks/useProviderHealth.js";
import { fixLabel } from "@/lib/providerHealth.js";
import { useProviderHealthStore } from "@/store/providerHealthStore.js";

export function ProviderUnavailableBanner({ providerId, onOpenProviderSettings }: { providerId: string | undefined; onOpenProviderSettings: (providerId: string) => void }) {
  const entry = useProviderHealthStore((state) => (providerId ? state.entries[providerId] : undefined));
  const { checkOne } = useProviderHealth();
  if (!providerId || !entry || entry.state === "ok" || entry.state === "unsupported") return null;
  const fix = fixLabel(entry.fix);
  return (
    <div role="alert" data-testid="provider-unavailable-banner" data-provider-id={providerId} className="mx-3 mb-2 flex flex-wrap items-center gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-ui-sm">
      <span><strong>{entry.name}</strong> is unavailable: {entry.reason}</span>
      <span className="ml-auto flex gap-2">
        {fix ? <Button size="sm" data-testid="provider-banner-fix" onClick={() => onOpenProviderSettings(providerId)}>{fix}</Button> : null}
        <Button size="sm" variant="ghost" data-testid="provider-banner-recheck" onClick={() => void checkOne(providerId)}>Re-check</Button>
      </span>
    </div>
  );
}
