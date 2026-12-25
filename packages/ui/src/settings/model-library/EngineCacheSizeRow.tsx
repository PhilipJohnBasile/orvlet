/**
 * Settings → Model library → Size of the saved prompt cache (row 2606). The engine trims the oldest
 * snapshots when the folder would pass this cap; the Engine monitor shows the size in use.
 */
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

const SIZE_CHOICES_GB = [1, 2, 4, 8, 16] as const;

export function EngineCacheSizeRow() {
  const { settings, loading, update } = useSettings();
  const { intl } = useOrvletIntl();
  const current = settings?.orvletAutomaticPromptCacheMaxGB ?? 16;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2" data-testid="engine-prompt-cache-size">
      <div className="min-w-0">
        <p className="text-ui-base font-medium text-foreground">
          {intl.formatMessage({ id: "settings.modelLibrary.promptCacheSize" })}
        </p>
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "settings.modelLibrary.promptCacheSizeDescription" })}
        </p>
      </div>
      <Select value={String(current)} disabled={!settings || loading} onValueChange={(nextValue) => void update({ orvletAutomaticPromptCacheMaxGB: Number(nextValue) }).catch((error: unknown) =>
            logger.warn("[ModelLibrary] Updating the prompt-cache size failed", error),
          )}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label={intl.formatMessage({ id: "settings.modelLibrary.promptCacheSize" })} data-testid="engine-prompt-cache-size-select">
<SelectValue />
</SelectTrigger>
<SelectContent>
        {SIZE_CHOICES_GB.map((gb) => (
          <SelectItem value={String(gb)} key={gb}>{`${gb} GB`}</SelectItem>
        ))}
      </SelectContent>
</Select>
    </div>
  );
}
