import { useEffect, useRef, useState } from "react";
import { orvletEngineCacheActionSchema, orvletEngineSlotNameSchema, type OrvletEngineCacheAction, type OrvletEngineCacheResult } from "@orvlet/shared/orvlet-engine";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useServices } from "@/hooks/useServices.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { describe } from "@/settings/local-models/localModelsShared.js";
import { formatBytes } from "./modelLibraryShared.js";

type SlotList = Extract<OrvletEngineCacheResult, { object: "list" }>;
type GraphStats = Extract<OrvletEngineCacheResult, { object: "orvlet.compiled_graph_cache" }>;

export function EngineCacheActions({ generation, onChanged }: { generation: number; onChanged: () => void }) {
  const { providerSettingsService } = useServices();
  const confirm = useConfirmDialog();
  const inFlight = useRef(false);
  const version = useRef(0);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [slots, setSlots] = useState<SlotList | null>(null);
  const [graphs, setGraphs] = useState<GraphStats | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    version.current++;
    inFlight.current = false;
    setBusy(false); setSlots(null); setGraphs(null); setNotice(""); setError("");
    return () => { version.current++; };
  }, [providerSettingsService, generation]);
  const validName = orvletEngineSlotNameSchema.safeParse(name).success;

  const run = async (request: Omit<OrvletEngineCacheAction, "generation"> & { name?: string }) => {
    if (inFlight.current) return;
    const own = version.current;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    const perform = providerSettingsService.runOrvletEngineCacheAction.bind(providerSettingsService);
    try {
      if (request.action === "wipe" || request.action === "eraseSlot") {
        const wipe = request.action === "wipe";
        const accepted = await confirm({
          title: wipe ? "Securely wipe the prompt cache?" : `Erase saved KV slot “${"name" in request ? request.name : ""}”?`,
          description: wipe
            ? "Drops kept prompt caches and attempts to overwrite eligible memory and disk data. The receipt shows any skipped data."
            : "This deletes the selected saved prompt state from the Engine’s slot store.",
          confirmLabel: wipe ? "Wipe prompt cache" : "Erase slot", cancelLabel: "Cancel", confirmVariant: "destructive",
        });
        if (!accepted || own !== version.current) return;
      }
      const result = await perform(orvletEngineCacheActionSchema.parse({ ...request, generation }));
      if (own !== version.current) return;
      switch (result.object) {
        case "list": setSlots(result); break;
        case "orvlet.compiled_graph_cache": setGraphs(result); break;
        case "orvlet.cache_wipe": {
          const { memory, disk } = result;
          const skipped = memory.skipped_shared + memory.skipped_noncontiguous + memory.skipped_in_use + memory.gguf_not_zeroed;
          setNotice(`${memory.kept_entries_dropped} entries dropped · ${formatBytes(memory.zeroed_bytes)} memory zeroed · ${skipped} memory items skipped · ${disk.verified_zero}/${disk.files} disk files verified · ${disk.shared} shared files`);
          if (disk.failed > 0) setError(`Wipe incomplete. ${disk.failed} disk files could not be overwritten and verified.`);
          onChanged();
          break;
        }
        case "orvlet.cache_slot_restore":
          setNotice(`Restored ${result.name} with ${result.tokens.toLocaleString()} tokens.`);
          onChanged();
          break;
        case "orvlet.cache_slot":
        case "orvlet.cache_slot_erase": {
          setNotice(result.object === "orvlet.cache_slot" ? `Saved ${result.name}.` : `Erased ${result.name}.`);
          onChanged();
          const updated = await perform({ action: "listSlots", generation });
          if (own === version.current && updated.object === "list") setSlots(updated);
        }
      }
    } catch (failure) {
      if (own === version.current) setError(describe(failure));
    } finally {
      if (own === version.current) { inFlight.current = false; setBusy(false); }
    }
  };

  return (
    <SettingsGroupCard>
      <div className="space-y-3 px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-ui-base font-medium">Cache management</p>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void run({ action: "wipe" })}>
            Secure wipe
          </Button>
        </div>
        <div className="space-y-2">
          <p className="text-ui-sm text-foreground-subtle">Named KV slots use the default API cache partition.</p>
          <div className="flex flex-wrap items-center gap-2">
            <Input aria-label="KV slot name" placeholder="Slot name" maxLength={64} value={name} className="w-40"
              onChange={(event) => setName(event.target.value)} />
            <Button type="button" variant="outline" size="sm" disabled={busy || !validName} onClick={() => void run({ action: "saveSlot", name })}>Save slot</Button>
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void run({ action: "listSlots" })}>List slots</Button>
          </div>
          {slots && (slots.data.length ? (
            <ul className="space-y-1">{slots.data.map((slot) => (
              <li key={slot.name} className="flex flex-wrap items-center gap-2 text-ui-sm">
                <span className="min-w-0 flex-1 break-words">{slot.name} · {slot.tokens.toLocaleString()} tokens · {formatBytes(slot.bytes)}{slot.model ? ` · ${slot.model}` : ""}</span>
                <Button type="button" variant="ghost" size="sm" disabled={busy} aria-label={`Restore ${slot.name}`} onClick={() => void run({ action: "restoreSlot", name: slot.name })}>Restore</Button>
                <Button type="button" variant="ghost" size="sm" disabled={busy} aria-label={`Erase ${slot.name}`} onClick={() => void run({ action: "eraseSlot", name: slot.name })}>Erase</Button>
              </li>
            ))}</ul>
          ) : <p className="text-ui-sm text-foreground-subtle">No saved KV slots.</p>)}
        </div>
        <div className="space-y-1">
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void run({ action: "graphs" })}>Read MLX compiled graph stats</Button>
          {graphs ? (
            <details className="text-ui-sm text-foreground-subtle">
              <summary className="cursor-pointer">
                {graphs.enabled ? "Enabled" : "Off"} · {graphs.entries.length} graphs · {formatBytes(graphs.reserved_bytes)} reserved · {graphs.counters.hits} hits
              </summary>
              <p>{graphs.counters.qualified} qualified · {graphs.counters.rejected} rejected · {graphs.counters.fallbacks} fallbacks · {graphs.counters.evictions} evictions · {graphs.pending_reservations} pending</p>
              <ul>{graphs.entries.map((entry, index) => <li key={index}>{entry.model} · {entry.graph} · {entry.state}</li>)}</ul>
            </details>
          ) : null}
        </div>
        {notice ? <p className="text-ui-sm text-foreground-subtle" role="status">{notice}</p> : null}
        {error ? <p className="text-ui-sm text-destructive" role="alert">{error}</p> : null}
      </div>
    </SettingsGroupCard>
  );
}
