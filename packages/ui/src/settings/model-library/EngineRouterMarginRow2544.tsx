/**
 * Model library → Engine → Router memory margin (row 2544,
 * specs/orvlet-engine-router-memory-margin-row-2544.md). Before a new model loads, the engine unloads
 * the least recently used idle, unpinned models so the configured amount of the admission budget
 * stays free. Blank or zero turns the margin off.
 */
import { useEffect, useRef, useState } from "react";
import { orvletEngineOptionsSchema, type OrvletEngineStatus } from "@orvlet/shared/orvlet-engine";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { formatBytes } from "./modelLibraryShared.js";

const MiB = 1024 ** 2;

/** Parses the MiB field: blank removes the setting, otherwise a whole MiB within the engine's range. */
export function parseRouterMarginDraft(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
    throw Error("Enter a whole number of MiB, or leave the field blank to turn the margin off.");
  }
  const parsed = orvletEngineOptionsSchema.shape.freeMemoryMarginBytes.safeParse(Number(trimmed) * MiB);
  if (!parsed.success) throw Error("The memory margin is outside the supported range.");
  return parsed.data ?? null;
}

export function EngineRouterMarginView({
  saved,
  ready,
  status,
  running,
  save,
  onChanged,
}: {
  saved: number | undefined;
  ready: boolean;
  status?: OrvletEngineStatus | null | undefined;
  running: boolean;
  save: (value: number | null) => Promise<unknown>;
  onChanged: () => void;
}) {
  const [draft, setDraft] = useState(() => (saved === undefined ? "" : String(saved / MiB)));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const inFlight = useRef(false);
  const revision = useRef(0);

  useEffect(() => {
    setDraft(saved === undefined ? "" : String(saved / MiB));
  }, [saved]);
  useEffect(() => {
    revision.current += 1;
    inFlight.current = false;
    setPending(false);
    setError(null);
    setMessage(null);
    return () => {
      revision.current += 1;
    };
  }, [running]);

  let parsed: number | null | undefined;
  let validation: string | undefined;
  try {
    parsed = parseRouterMarginDraft(draft);
  } catch (cause) {
    validation = cause instanceof Error ? cause.message : "Invalid memory margin.";
  }
  const changed = parsed !== undefined && (parsed ?? undefined) !== (saved ?? undefined);

  const commit = async () => {
    if (inFlight.current || parsed === undefined) return;
    const attempt = revision.current;
    inFlight.current = true;
    setPending(true);
    setError(null);
    setMessage(null);
    try {
      await save(parsed);
      if (attempt !== revision.current) return;
      setMessage(
        parsed === null
          ? "The memory margin is off."
          : `The router keeps ${formatBytes(parsed)} free before a new model loads.`,
      );
      onChanged();
    } catch (cause) {
      if (attempt === revision.current) {
        setError(cause instanceof Error ? cause.message : "The memory margin could not be saved.");
      }
    } finally {
      if (attempt === revision.current) {
        inFlight.current = false;
        setPending(false);
      }
    }
  };

  const liveMargin = status?.freeMemoryMarginBytes;
  return (
    <div className="min-w-0 space-y-3" data-testid="engine-router-margin">
      <div>
        <h3 className="text-ui-lg font-semibold text-foreground">Router memory margin</h3>
        <p className="mt-1 text-ui-base leading-6 text-foreground-subtle">
          Before a new model loads, unload the least recently used idle models so at least this much of the memory budget
          stays free. Blank or zero turns the margin off. Pinned models and models serving a request are never unloaded.
        </p>
      </div>
      <SettingsRow
        label="Keep free before a new model loads"
        control={
          <div className="flex w-full items-center gap-2">
            <Input
              aria-label="Router memory margin (MiB)"
              inputMode="numeric"
              value={draft}
              disabled={!ready || pending}
              placeholder="Off"
              className="min-w-0 flex-1 text-right tabular-nums"
              onChange={(event) => setDraft(event.target.value)}
            />
            <span aria-hidden="true" className="text-ui-base text-foreground-subtle">
              MiB
            </span>
          </div>
        }
      />
      <div className="space-y-2 border-t border-border px-4 py-3">
        <Button disabled={!ready || pending || !changed || parsed === undefined} onClick={() => void commit()}>
          Save margin
        </Button>
        {running && status ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid="engine-router-margin-observed">
            {liveMargin && liveMargin > 0
              ? `The router keeps ${formatBytes(liveMargin)} free; it unloaded ${status.marginEvictions ?? 0} model${(status.marginEvictions ?? 0) === 1 ? "" : "s"} for it${status.lastMarginEviction ? ` (last: ${status.lastMarginEviction})` : ""}.`
              : "The router memory margin is off."}
          </p>
        ) : (
          <p className="text-ui-sm text-foreground-subtle">Saved values apply when the Engine is running.</p>
        )}
        {pending ? (
          <p role="status" className="text-ui-sm text-foreground-subtle">
            Waiting for the memory operation…
          </p>
        ) : null}
        {message ? (
          <p role="status" className="text-ui-sm text-foreground-subtle">
            {message}
          </p>
        ) : null}
        {error || validation ? (
          <p role="alert" className="text-ui-sm text-destructive">
            {error ?? validation}
          </p>
        ) : null}
      </div>
    </div>
  );
}

export function EngineRouterMargin({
  status,
  running,
  onChanged,
}: {
  status?: OrvletEngineStatus | null | undefined;
  running: boolean;
  onChanged: () => void;
}) {
  const { settings, update } = useSettings();
  return (
    <EngineRouterMarginView
      saved={settings?.orvletEngineFreeMemoryMarginBytes}
      ready={settings !== null}
      status={status}
      running={running}
      save={(value) => update({ orvletEngineFreeMemoryMarginBytes: value })}
      onChanged={onChanged}
    />
  );
}
