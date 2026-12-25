/** Explicit local memory settings; Main and the Engine own all live limits and buffers. */
import React, { useEffect, useRef, useState } from "react";
import { orvletEngineOptionsSchema, type OrvletEngineStatus, type OrvletEngineBufferCacheClear } from "@orvlet/shared/orvlet-engine";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useServices } from "@/hooks/useServices.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

function formatBinaryMemory(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const gib = 1024 ** 3;
  const mib = 1024 ** 2;
  const kib = 1024;
  if (bytes >= gib) return `${(bytes / gib).toFixed(1)} GiB`;
  if (bytes >= mib) {
    const val = bytes / mib;
    return `${Number.isInteger(val) ? val : val.toFixed(1)} MiB`;
  }
  if (bytes >= kib) return `${Math.round(bytes / kib)} KiB`;
  return `${Math.round(bytes)} B`;
}

const fields = [
  { key: "orvletEngineMemoryLimitBytes", wire: "memoryLimitBytes", label: "MLX allocation limit" },
  { key: "orvletEngineCacheLimitBytes", wire: "cacheLimitBytes", label: "MLX buffer-cache limit" },
  { key: "orvletEngineWiredLimitBytes", wire: "wiredLimitBytes", label: "Admission budget ceiling" },
] as const;
type Key = typeof fields[number]["key"];
export type EngineMemorySettings = Partial<Record<Key, number>>;
export type EngineMemoryPatch = Partial<Record<Key, number | null>>;
type Draft = Record<Key, string>;
const draftFor = (saved: EngineMemorySettings): Draft => Object.fromEntries(fields.map(f => [f.key, saved[f.key] === undefined ? "" : String(saved[f.key]! / 1024 ** 2)])) as Draft;

export function parseEngineMemoryDraft(draft: Draft, saved?: EngineMemorySettings): EngineMemoryPatch {
  return Object.fromEntries(fields.map(f => {
    const text = draft[f.key].trim();
    if (saved && draft[f.key] === draftFor(saved)[f.key]) {
      const previous = saved[f.key];
      return [f.key, previous === undefined ? null : orvletEngineOptionsSchema.shape[f.wire].parse(previous)];
    }
    if (!text) return [f.key, null];
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw Error("Enter a whole number of MiB, or leave the field blank for its default.");
    const parsed = orvletEngineOptionsSchema.shape[f.wire].safeParse(Number(text) * 1024 ** 2);
    if (!parsed.success) throw Error(f.label + " is outside the supported range.");
    return [f.key, parsed.data];
  }));
}

export function EngineMemoryControlsView({ saved, ready, status, running, save, clear, onChanged, operationOwner }: {
  saved: EngineMemorySettings; ready: boolean; status?: OrvletEngineStatus | null; running: boolean;
  save: (patch: EngineMemoryPatch) => Promise<unknown>; clear: () => Promise<OrvletEngineBufferCacheClear>; onChanged: () => void;
  operationOwner?: object;
}) {
  const [draft, setDraft] = useState<Draft>(() => draftFor(saved));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clearMessage, setClearMessage] = useState<string | null>(null);
  const revision = useRef(0);
  const inFlight = useRef(false);
  useEffect(() => { setDraft(draftFor(saved)); }, [operationOwner, saved.orvletEngineMemoryLimitBytes, saved.orvletEngineCacheLimitBytes, saved.orvletEngineWiredLimitBytes]);
  useEffect(() => {
    revision.current += 1; inFlight.current = false;
    setPending(false); setError(null); setClearMessage(null);
    return () => { revision.current += 1; };
  }, [operationOwner, running]);
  let parsed: EngineMemoryPatch | undefined, validation: string | undefined;
  try { parsed = parseEngineMemoryDraft(draft, saved); } catch (cause) { validation = cause instanceof Error ? cause.message : "Invalid memory limit."; }
  const changed = parsed && fields.some(f => (parsed![f.key] ?? undefined) !== saved[f.key]);
  const perform = async (operation: () => Promise<unknown>) => {
    if (inFlight.current) return;
    const attempt = revision.current;
    inFlight.current = true;
    setPending(true); setError(null); setClearMessage(null);
    try {
      const message = await operation();
      if (attempt !== revision.current) return;
      if (typeof message === "string") setClearMessage(message);
      onChanged();
    }
    catch (cause) { if (attempt === revision.current) setError(cause instanceof Error ? cause.message : "The memory operation failed."); }
    finally { if (attempt === revision.current) { inFlight.current = false; setPending(false); } }
  };
  const saveLimits = () => {
    if (parsed) void perform(() => save(Object.fromEntries(fields.filter(f => (parsed![f.key] ?? undefined) !== saved[f.key]).map(f => [f.key, parsed![f.key]]))));
  };
  // Live observations lead on the Monitor page so Active/Cached/Peak stay above the fold at default desktop heights.
  const formatObservedBytes = (bytes: number): string => formatBinaryMemory(bytes);
  return <div className="min-w-0 space-y-2.5" data-testid="engine-memory-controls">
    <div>
      <h2 className="text-ui-lg font-medium text-foreground">MLX memory</h2>
      <p className="mt-0.5 max-w-[70ch] text-ui-sm leading-5 text-foreground-subtle">Live Engine observations and optional MiB overrides. Leave any limit blank to use its automatic default (buffer-cache default is 256 MiB; 0 disables caching).</p>
    </div>
    <SettingsGroupCard>
      <div className="py-3">
        {running && status ? (
          <dl
            data-testid="engine-memory-observed"
            className={
              typeof status.memory.processFootprintBytes === "number" && status.memory.processFootprintBytes > 0
                ? "grid grid-cols-2 gap-x-6 gap-y-2 text-ui-sm sm:grid-cols-4"
                : "grid grid-cols-3 gap-x-6 gap-y-2 text-ui-sm"
            }
          >
            {[
              ...(typeof status.memory.processFootprintBytes === "number" && status.memory.processFootprintBytes > 0
                ? [{ label: "Engine footprint", value: formatObservedBytes(status.memory.processFootprintBytes), title: "Current resident memory of the Orvlet Engine process" }]
                : []),
              { label: "MLX active", value: formatObservedBytes(status.memory.mlxActiveBytes), title: "Current active MLX GPU allocations" },
              { label: "MLX peak (session)", value: formatObservedBytes(status.memory.mlxPeakBytes), title: "Highest MLX GPU memory observed since Engine start" },
              { label: "MLX cache", value: formatObservedBytes(status.memory.mlxCacheBytes), title: "Reusable MLX buffer cache currently retained" },
            ].map((item) => (
              <div key={item.label} className="flex flex-col gap-0.5" title={item.title}>
                <dt className="text-ui-sm text-foreground-subtle">{item.label}</dt>
                <dd className="font-mono text-ui-base font-medium tabular-nums text-foreground">{item.value}</dd>
              </div>
            ))}
          </dl>
        ) : <p className="text-ui-sm text-foreground-subtle">No live memory observations. Saved limits apply when the Engine is running.</p>}
      </div>
      {fields.map((f) => {
        const defaultBytes =
          running && status
            ? f.key === "orvletEngineMemoryLimitBytes"
              ? status.memory.mlxMemoryLimitBytes
              : f.key === "orvletEngineCacheLimitBytes"
                ? status.memory.mlxCacheLimitBytes
                : status.memory.budgetBytes
            : null;
        const defaultMiB =
          typeof defaultBytes === "number" && defaultBytes > 0
            ? Math.round(defaultBytes / 1024 ** 2).toLocaleString("en-US")
            : null;
        const effectiveDescription =
          typeof defaultBytes === "number" && defaultBytes > 0 && defaultMiB
            ? defaultBytes >= 1024 ** 3
              ? `Automatic: ${formatObservedBytes(defaultBytes)} (${defaultMiB} MiB)`
              : `Automatic: ${defaultMiB} MiB`
            : undefined;
        return (
          <SettingsRow key={f.key} label={f.label} description={effectiveDescription} control={
            <div className="relative inline-flex items-center">
              <Input aria-label={f.label + " (MiB)"} inputMode="numeric" value={draft[f.key]} disabled={!ready || pending} placeholder="Automatic"
                className="w-40 pr-10 text-right font-mono tabular-nums placeholder:text-left placeholder:font-sans placeholder:text-foreground-subtlest"
                onChange={event => setDraft(previous => ({ ...previous, [f.key]: event.target.value }))} />
              <span aria-hidden="true" className="pointer-events-none absolute right-2.5 text-ui-xs text-foreground-subtle">MiB</span>
            </div>
          } />
        );
      })}
      <div className="space-y-2 border-t border-border py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={!ready || pending || !changed || !parsed} onClick={saveLimits}>Save memory limits</Button>
          <Button
            variant="outline"
            disabled={!running || pending || (status !== undefined && status !== null && status.memory.mlxCacheBytes === 0)}
            title={
              running && status && status.memory.mlxCacheBytes === 0
                ? "No cached MLX buffers to clear"
                : undefined
            }
            onClick={() => void perform(async () => {
              const result = await clear();
              return result.deferred ? "Buffer clearing is deferred until the last resident MLX model releases its buffers." : "Reusable MLX buffers cleared.";
            })}
          >
            Clear MLX buffer cache
          </Button>
        </div>
        <p className="text-ui-sm text-foreground-subtle">Changes apply while the Engine runs. Clearing preserves loaded models and prompt caches.</p>
        {pending ? <p role="status" className="text-ui-sm text-foreground-subtle">Waiting for the memory operation…</p> : null}
        {clearMessage ? <p role="status" className="text-ui-sm text-foreground-subtle">{clearMessage}</p> : null}
        {error || validation ? <p role="alert" className="text-ui-sm text-destructive">{error ?? validation}</p> : null}
      </div>
    </SettingsGroupCard>
  </div>;
}

export function EngineMemoryControls({ status, running, onChanged }: { status?: OrvletEngineStatus | null; running: boolean; onChanged: () => void }) {
  const { settings, update } = useSettings();
  const services = useServices();
  const { providerSettingsService } = services;
  return <EngineMemoryControlsView saved={settings ?? {}} ready={settings !== null} status={status} running={running}
    save={patch => update(patch)} clear={() => providerSettingsService.clearOrvletEngineMLXBufferCache()} onChanged={onChanged} operationOwner={services} />;
}
