// Composer indicator of the privacy filter (specs/privacy-filter.md, "Interface"): shown while the
// selected model's provider redacts secrets and personal data before requests leave this Mac.
import { ShieldCheckIcon } from "lucide-react";
import { resolvePrivacyFilterPolicy } from "@orvlet/provider";
import type { ModelSelectionView } from "@orvlet/services";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";

export function isPrivacyFilterActiveForProvider(
  view: ModelSelectionView | null | undefined,
  providerId: string | null | undefined,
): boolean {
  if (!view || !providerId) return false;
  const provider = view.providers.find((candidate) => candidate.providerId === providerId);
  return provider ? resolvePrivacyFilterPolicy(provider.config.api).active : false;
}

const DESCRIPTION =
  "Privacy filter on: secrets and personal data are replaced with placeholders before requests leave this Mac. Each turn shows what was redacted.";

export function ComposerPrivacyFilterBadge() {
  return (
    <ControlHintTooltip title={DESCRIPTION}>
      <span
        tabIndex={0}
        aria-label={DESCRIPTION}
        data-testid="composer-privacy-filter"
        className="inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-ui-sm text-foreground-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-input-border-focused)]"
      >
        <ShieldCheckIcon className="size-3.5" aria-hidden />
        <span className="hidden @xl/composer:inline">Privacy filter</span>
      </span>
    </ControlHintTooltip>
  );
}
