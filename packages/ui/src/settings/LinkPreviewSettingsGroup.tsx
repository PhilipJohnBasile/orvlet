// Settings → Privacy → Link previews (specs/link-previews.md). Off by default; Main enforces the same
// policy, so the renderer never loads a preview the setting does not allow.
import { useCallback } from "react";
import { normalizeLinkPreviewDomain, type LinkPreviewMode } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { InlineSavedTextRow } from "@/settings/InlineSavedTextRow.js";
import { SettingsSegmentedTabs } from "@/settings/SettingsSegmentedTabs.js";

const MODE_ITEMS: ReadonlyArray<{ label: string; value: LinkPreviewMode }> = [
  { label: "Off", value: "off" },
  { label: "Allowed domains", value: "allowedDomains" },
  { label: "All links", value: "all" },
];

/** Comma or whitespace separated domains, normalized; invalid entries are dropped. Pure. */
export function parseLinkPreviewDomainDraft(draft: string): string[] {
  const domains = draft
    .split(/[\s,]+/u)
    .map((entry) => normalizeLinkPreviewDomain(entry))
    .filter((entry): entry is string => entry !== null);
  return [...new Set(domains)];
}

export function LinkPreviewSettingsGroup() {
  const platform = useOptionalPlatform();
  const { settings, update } = useSettings();
  const mode: LinkPreviewMode = settings?.linkPreviewMode ?? "off";
  const domains = settings?.linkPreviewAllowedDomains ?? [];

  const save = useCallback(
    async (patch: { linkPreviewMode?: LinkPreviewMode; linkPreviewAllowedDomains?: string[] }) => {
      try {
        await update(patch);
      } catch (error) {
        logger.warn("[settings] saving link previews failed", { error: String(error) });
        toast("The link preview setting could not be saved.", { variant: "warning" });
      }
    },
    [update],
  );

  // Previews are fetched by the desktop app's Main process only.
  if (!platform?.fetchLinkPreview) return null;
  return (
    <SettingsSubsection
      title="Link previews"
      description="A preview loads the page from the site, which learns that the link was viewed. Nothing is loaded while previews are off."
    >
      {/* The three-way choice is wider than the control column, so it sits under the description. */}
      <div className="px-4 py-3">
        <div className="text-ui-base font-medium text-foreground">Show previews for links</div>
        <div className="mt-1 text-ui-base leading-6 text-foreground-subtle">
          Cards with the title, description and image under an assistant message's links.
        </div>
        <div className="mt-3 flex">
          <SettingsSegmentedTabs
            items={MODE_ITEMS}
            value={mode}
            onValueChange={(next) => void save({ linkPreviewMode: next })}
          />
        </div>
      </div>
      {mode === "allowedDomains" ? (
        <InlineSavedTextRow
          label="Allowed domains"
          description="Separate with commas. example.com also allows its subdomains, such as docs.example.com."
          value={domains.join(", ")}
          placeholder="github.com, developer.apple.com"
          normalize={(draft) => parseLinkPreviewDomainDraft(draft).join(", ")}
          onSave={(value) =>
            save({ linkPreviewAllowedDomains: parseLinkPreviewDomainDraft(value) })
          }
        />
      ) : null}
    </SettingsSubsection>
  );
}
