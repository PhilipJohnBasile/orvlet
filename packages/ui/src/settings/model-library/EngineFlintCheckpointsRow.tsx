/**
 * Settings → Model library → Flint prefix checkpoints (row 2161, specs/orvlet-engine-flint-prefix-checkpoints-row-2161.md).
 * Shows how many prefill checkpoints the loaded Flint model retains (up to 64), the memory they hold and the cap, and
 * changes the cap. Desktop only; hidden when no Flint model is loaded.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { OrvletEngineFlintCheckpoints } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { describe } from "@/settings/local-models/localModelsShared.js";

const GIB = 1024 ** 3;

export function EngineFlintCheckpointsRow() {
  const platform = useOptionalPlatform();
  const { intl } = useOrvletIntl();
  const [status, setStatus] = useState<OrvletEngineFlintCheckpoints | null>(null);
  const [capGiB, setCapGiB] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const busyRef = useRef(false);

  const apply = useCallback((next: OrvletEngineFlintCheckpoints | null) => {
    setStatus(next);
    if (next) setCapGiB(String(Math.round((next.capBytes / GIB) * 100) / 100));
  }, []);

  const refresh = useCallback(async () => {
    if (!platform?.getOrvletFlintCheckpoints) return;
    try {
      apply(await platform.getOrvletFlintCheckpoints());
    } catch (error) {
      logger.warn("[ModelLibrary] Reading the Flint checkpoint status failed", error);
    }
  }, [platform, apply]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = async (update: { memoryCapBytes?: number; clear?: boolean }) => {
    if (busyRef.current || !platform?.setOrvletFlintCheckpoints) return;
    busyRef.current = true;
    setBusy(true);
    setNotice(null);
    try {
      apply(await platform.setOrvletFlintCheckpoints(update));
    } catch (error) {
      logger.warn("[ModelLibrary] Updating the Flint checkpoints failed", error);
      setNotice(intl.formatMessage({ id: "settings.modelLibrary.flintCheckpointsError" }, { error: describe(error) }));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  if (!platform?.getOrvletFlintCheckpoints || !status) return null;
  const parsed = Number(capGiB);
  const valid = Number.isFinite(parsed) && parsed >= 0 && parsed <= 64;
  return (
    <div className="space-y-2" data-testid="engine-flint-checkpoints">
      <p className="text-ui-sm font-medium">{intl.formatMessage({ id: "settings.modelLibrary.flintCheckpoints" })}</p>
      <p className="text-ui-sm text-foreground-subtle">
        {intl.formatMessage({ id: "settings.modelLibrary.flintCheckpointsDescription" }, { max: status.maximumCheckpoints })}
      </p>
      <p className="text-ui-sm text-foreground-subtle" role="status" data-testid="engine-flint-checkpoints-status">
        {intl.formatMessage(
          { id: "settings.modelLibrary.flintCheckpointsStatus" },
          {
            count: status.count,
            max: status.maximumCheckpoints,
            used: (status.bytes / GIB).toFixed(2),
            hits: status.hits,
            misses: status.misses,
          },
        )}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-ui-sm" htmlFor="engine-flint-checkpoints-cap">
          {intl.formatMessage({ id: "settings.modelLibrary.flintCheckpointsCap" })}
        </label>
        <Input
          id="engine-flint-checkpoints-cap"
          className="w-24"
          inputMode="decimal"
          value={capGiB}
          onChange={(event) => setCapGiB(event.target.value)}
          data-testid="engine-flint-checkpoints-cap"
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy || !valid}
          onClick={() => void run({ memoryCapBytes: Math.round(parsed * GIB) })}
          data-testid="engine-flint-checkpoints-save"
        >
          {intl.formatMessage({ id: "settings.modelLibrary.flintCheckpointsSave" })}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy || status.count === 0}
          onClick={() => void run({ clear: true })}
          data-testid="engine-flint-checkpoints-clear"
        >
          {intl.formatMessage({ id: "settings.modelLibrary.flintCheckpointsClear" })}
        </Button>
      </div>
      {notice ? (
        <p className="text-ui-sm text-foreground-subtle" role="status">
          {notice}
        </p>
      ) : null}
    </div>
  );
}
