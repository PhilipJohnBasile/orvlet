import { EngineCacheActions } from "./EngineCacheActions.js";
import { EngineCacheWarm } from "./EngineCacheWarm.js";
import { EngineMetricsFileRow } from "@/settings/model-library/EngineMetricsFileRow.js";
import { EngineCacheEncryptionRow } from "./EngineCacheEncryptionRow.js";
import { EngineCacheSizeRow } from "./EngineCacheSizeRow.js";
import { EnginePleRowCacheRow } from "./EnginePleRowCacheRow.js";
import { EngineFlintCheckpointsRow } from "./EngineFlintCheckpointsRow.js";
/**
 * Engine page: kept prompt caches with Clear cache, and the loaded model's parsers
 * (specs/orvlet-engine-cache-and-reasoning.md). Partition ids only; never a key, salt or prompt.
 */
import { useEffect, useRef, useState } from "react";
import { Loader2Icon, Trash2Icon } from "lucide-react";
import type { OrvletEngineMonitorSnapshot } from "@orvlet/shared/orvlet-engine-monitor";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { describe } from "@/settings/local-models/localModelsShared.js";
import {
  cacheSummaryText,
  hitRateText,
  parserRows,
  partitionLabel,
  partitionRows,
  reuseText,
  slotsText,
} from "./engineCacheShared.js";
import { formatBytes, formatTokens } from "./modelLibraryShared.js";

export function EngineCacheCards({
  snapshot,
  running,
  generation,
  onChanged,
}: {
  snapshot: OrvletEngineMonitorSnapshot;
  running: boolean;
  generation?: number;
  onChanged: () => void;
}) {
  const { providerSettingsService, settingService } = useServices();
  const { settings, loading: settingsLoading, update } = useSettings();
  const { intl } = useOrvletIntl();
  const [clearing, setClearing] = useState(false);
  const [clearingPartition, setClearingPartition] = useState<string | null>(null);
  const [updatingPersistence, setUpdatingPersistence] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const revision = useRef(0);
  const clearingRef = useRef(false);
  const updatingPersistenceRef = useRef(false);
  useEffect(() => {
    revision.current += 1; clearingRef.current = false; updatingPersistenceRef.current = false;
    setClearing(false); setClearingPartition(null); setUpdatingPersistence(false); setNotice(null);
    return () => { revision.current += 1; };
  }, [providerSettingsService, settingService, running]);
  const cache = snapshot.cache;
  const model = snapshot.status?.model;
  const spill = model?.kvSpill;
  const rows = parserRows(snapshot.parsers);

  const clear = async () => {
    if (!running || clearingRef.current) return;
    const attempt = revision.current;
    clearingRef.current = true;
    setClearing(true);
    setNotice(null);
    try {
      await providerSettingsService.clearOrvletEngineCache();
      if (attempt !== revision.current) return;
      setNotice(intl.formatMessage({ id: "settings.modelLibrary.promptCacheClearSuccess" }));
      onChanged();
    } catch (error) {
      if (attempt !== revision.current) return;
      logger.warn("[ModelLibrary] Clearing the engine prompt cache failed", error);
      setNotice(intl.formatMessage({ id: "settings.modelLibrary.promptCacheClearError" }, { error: describe(error) }));
    } finally {
      if (attempt === revision.current) { clearingRef.current = false; setClearing(false); }
    }
  };

  const clearPartition = async (partitionId: string) => {
    if (!running || clearingRef.current) return;
    const attempt = revision.current;
    clearingRef.current = true;
    setClearingPartition(partitionId);
    setNotice(null);
    try {
      const result = await providerSettingsService.clearOrvletEngineCache(partitionId);
      if (attempt !== revision.current) return;
      setNotice(
        `Cleared ${result.cleared} partition ${result.cleared === 1 ? "cache" : "caches"} (${formatTokens(result.tokens)} tokens) for ${partitionLabel(partitionId)}.`,
      );
      onChanged();
    } catch (error) {
      if (attempt !== revision.current) return;
      logger.warn("[ModelLibrary] Clearing partition prompt cache failed", error);
      setNotice(intl.formatMessage({ id: "settings.modelLibrary.promptCacheClearError" }, { error: describe(error) }));
    } finally {
      if (attempt === revision.current) {
        clearingRef.current = false;
        setClearingPartition(null);
      }
    }
  };

  const setAutomaticPersistence = async (enabled: boolean) => {
    if (updatingPersistenceRef.current) return;
    const attempt = revision.current;
    updatingPersistenceRef.current = true;
    setUpdatingPersistence(true);
    setNotice(null);
    try {
      await update({ orvletAutomaticPromptCachePersistence: enabled });
      if (attempt !== revision.current) return;
      onChanged();
    } catch (error) {
      if (attempt !== revision.current) return;
      logger.warn("[ModelLibrary] Updating automatic prompt-cache persistence failed", error);
      setNotice(intl.formatMessage({ id: "settings.modelLibrary.promptCachePersistenceError" }, { error: describe(error) }));
    } finally {
      if (attempt === revision.current) { updatingPersistenceRef.current = false; setUpdatingPersistence(false); }
    }
  };

  return (
    <>
      <SettingsGroupCard>
        <div className="space-y-2 px-4 py-3" data-testid="engine-automatic-prompt-cache-settings">
          <SwitchRow
            label={intl.formatMessage({ id: "settings.modelLibrary.promptCachePersistence" })}
            description={intl.formatMessage({ id: "settings.modelLibrary.promptCachePersistenceDescription" })}
            checked={settings?.orvletAutomaticPromptCachePersistence === true}
            disabled={!settings || settingsLoading || updatingPersistence}
            onChange={setAutomaticPersistence}
            testId="engine-automatic-prompt-cache-persistence"
          />
          {settings?.orvletAutomaticPromptCachePersistence === true ? <EngineCacheSizeRow /> : null}
          {settings?.orvletAutomaticPromptCachePersistence === true || settings?.orvletPromptCacheEncryption === true ? (
            <EngineCacheEncryptionRow />
          ) : null}
          <EngineFlintCheckpointsRow />
          <SwitchRow
            label={intl.formatMessage({ id: "settings.modelLibrary.recurrentStateBF16" })}
            description={intl.formatMessage({ id: "settings.modelLibrary.recurrentStateBF16Description" })}
            checked={settings?.orvletRecurrentStateBF16 === true}
            disabled={!settings || settingsLoading}
            onChange={(checked) => void update({ orvletRecurrentStateBF16: checked })}
            testId="engine-recurrent-state-bf16"
          />
          <EnginePleRowCacheRow />
          <EngineMetricsFileRow />
          <div className="flex flex-wrap items-center justify-between gap-2">
            {notice ? (
              <p className="text-ui-sm text-foreground-subtle" role="status" data-testid="engine-prompt-cache-notice">
                {notice}
              </p>
            ) : <span />}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!running || clearing || clearingPartition !== null}
              onClick={() => void clear()}
              data-testid="engine-monitor-clear-cache"
            >
              {clearing ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : <Trash2Icon aria-hidden="true" />}
              {intl.formatMessage({ id: "settings.modelLibrary.promptCacheClear" })}
            </Button>
          </div>
        </div>
      </SettingsGroupCard>
      {running && generation !== undefined ? <EngineCacheActions key={generation} generation={generation} onChanged={onChanged} /> : null}
      {model?.kvHotCacheMB != null ? (
        <SettingsGroupCard>
          <div className="space-y-1 px-4 py-3 text-ui-sm text-foreground-subtle" data-testid="engine-kv-hot-cache">
            <p className="text-ui-base font-medium text-foreground">Paged KV hot tier</p>
            <p>{model.kvHotCacheMB.toLocaleString()} MB budget · {formatBytes(model.kvResidentBytes)} resident · {formatBytes(model.kvSpilledBytes)} spilled</p>
            {spill ? <>
              <p>{spill.evictions} evictions · {spill.reloads} reloads · {formatBytes(spill.bytesRead)} read · {formatBytes(spill.bytesWritten)} written</p>
              <p>{spill.waits} waits ({spill.waitSeconds.toFixed(2)} s) · {spill.maskedFallbacks} masked fallbacks · {spill.readFailures + spill.writeFailures} I/O failures</p>
            </> : null}
          </div>
        </SettingsGroupCard>
      ) : null}
      {cache ? (
        <SettingsGroupCard>
          <div className="space-y-2 px-4 py-3" data-testid="engine-monitor-prompt-cache">
            <span className="text-ui-base font-medium text-foreground">Prompt cache</span>
            <p className="text-ui-sm text-foreground" data-testid="engine-monitor-prompt-cache-summary">
              {cacheSummaryText(cache)}
            </p>
            <p className="text-ui-xs text-foreground-subtle">{reuseText(cache)}</p>
            <p className="text-ui-xs text-foreground-subtle">
              Each task sends its own cache key, so tasks never share cached prefixes. Keys are shown only as ids.
              {slotsText(cache) ? ` ${slotsText(cache)}` : ""}
            </p>
            <EngineCacheWarm model={snapshot.status?.model?.id} running={running} onChanged={onChanged} />
            {cache.partitions.length > 0 ? (
              <div
                className="overflow-x-auto rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
                tabIndex={0}
                role="region"
                aria-label="Prompt cache partitions table"
              >
                <table className="w-full text-left text-ui-sm">
                  <caption className="sr-only">Prompt cache partitions, kept ones first</caption>
                  <thead className="text-foreground-subtle">
                    <tr>
                      <th scope="col" className="py-1 pr-3 font-normal">Partition</th>
                      <th scope="col" className="py-1 pr-3 font-normal">Kept</th>
                      <th scope="col" className="py-1 pr-3 font-normal">Hits</th>
                      <th scope="col" className="py-1 pr-3 font-normal">Reused tokens</th>
                      <th scope="col" className="py-1 text-right font-normal">Action</th>
                    </tr>
                  </thead>
                  <tbody className="text-foreground">
                    {partitionRows(cache).map((partition) => (
                      <tr key={partition.id} className="border-t border-border" data-testid="engine-monitor-cache-partition">
                        <td className="py-1 pr-3 font-mono whitespace-nowrap">{partitionLabel(partition.id)}</td>
                        <td className="py-1 pr-3 whitespace-nowrap">
                          {partition.retained ? `${formatTokens(partition.tokens)} tokens, ${formatBytes(partition.bytes)}` : "—"}
                        </td>
                        <td className="py-1 pr-3 whitespace-nowrap">{hitRateText(partition.hits, partition.misses)}</td>
                        <td className="py-1 pr-3 whitespace-nowrap">{partition.reusedTokens === 0 ? "0" : formatTokens(partition.reusedTokens)}</td>
                        <td className="py-1 text-right whitespace-nowrap">
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={!running || clearing || clearingPartition !== null}
                            data-testid={`engine-monitor-clear-partition:${partition.id}`}
                            aria-label={`Clear cache for partition ${partitionLabel(partition.id)}`}
                            onClick={() => void clearPartition(partition.id)}
                          >
                            {clearingPartition === partition.id ? (
                              <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
                            ) : null}
                            Clear
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>
        </SettingsGroupCard>
      ) : null}
      {snapshot.parsers ? (
        <SettingsGroupCard>
          <div className="space-y-2 px-4 py-3" data-testid="engine-monitor-parsers">
            <span className="text-ui-base font-medium text-foreground">Parsers</span>
            {rows.length === 0 ? (
              <p className="text-ui-sm text-foreground-subtle">No model loaded.</p>
            ) : (
              <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-ui-sm">
                {rows.map((row) => (
                  <div key={row.label} className="contents">
                    <dt className="text-foreground-subtle">{row.label}</dt>
                    <dd className="min-w-0 break-words text-foreground" data-testid="engine-monitor-parser-row">
                      {row.value}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
            <p className="text-ui-xs text-foreground-subtle">
              This engine parses {snapshot.parsers.available.toolCalls.length} tool-call formats,{" "}
              {snapshot.parsers.available.reasoning.length} reasoning formats and{" "}
              {snapshot.parsers.available.structuredOutput.length} structured-output formats.
            </p>
          </div>
        </SettingsGroupCard>
      ) : null}
    </>
  );
}
