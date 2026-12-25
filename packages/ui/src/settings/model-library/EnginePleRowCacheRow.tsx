/**
 * Settings → Model library → Streamed embedding-table cache (row 2533, specs/qwen4-exp-architecture.md).
 * Size in MiB of the bounded row cache of a per-layer n-gram table that streams from disk, or Off to load
 * the whole table. Absent keeps the 64 MiB default.
 */
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";

const SIZE_CHOICES_MIB = [16, 32, 64, 128, 256, 1024] as const;
const DEFAULT_MIB = 64;
const OFF_VALUE = "0";

export function EnginePleRowCacheRow() {
  const { settings, loading, update } = useSettings();
  const { intl } = useOrvletIntl();
  const saved = settings?.orvletEnginePleRowCacheMiB;
  const value = String(saved ?? DEFAULT_MIB);
  const label = intl.formatMessage({ id: "settings.modelLibrary.pleRowCache" });
  return (
    <div className="flex flex-wrap items-center justify-between gap-2" data-testid="engine-ple-row-cache">
      <div className="min-w-0">
        <p className="text-ui-base font-medium text-foreground">{label}</p>
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "settings.modelLibrary.pleRowCacheDescription" })}
        </p>
      </div>
      <Select
        value={value}
        disabled={!settings || loading}
        onValueChange={(nextValue) => {
          void update({ orvletEnginePleRowCacheMiB: Number(nextValue) }).catch((error: unknown) =>
            logger.warn("[ModelLibrary] Updating the streamed-table cache size failed", error),
          );
        }}
      >
        <SelectTrigger
          aria-label={label}
          className="w-48"
          data-testid="engine-ple-row-cache-select"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {SIZE_CHOICES_MIB.map((mib) => (
            <SelectItem key={mib} value={String(mib)}>
              {`${mib} MiB${mib === DEFAULT_MIB ? " (default)" : ""}`}
            </SelectItem>
          ))}
          <SelectItem value={OFF_VALUE}>
            {intl.formatMessage({ id: "settings.modelLibrary.pleRowCacheOff" })}
          </SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}
