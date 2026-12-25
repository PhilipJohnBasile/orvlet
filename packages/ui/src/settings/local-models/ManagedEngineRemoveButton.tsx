import { useState } from "react";
import type { ManagedEngineStatus } from "@orvlet/shared/managed-engine-installs";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog.js";
import { plainManagedEngineError, type ManagedEnginesController } from "./useManagedEngines.js";

/** Confirmation holds no install truth; Main validates the current record when invoked. */
export function ManagedEngineRemoveButton({ controller, engine, disabled }: {
  controller: ManagedEnginesController; engine: ManagedEngineStatus; disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!engine.current && !engine.previous) return null;
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await controller.run((api) => api.remove({ engine: engine.engine }));
      setOpen(false);
    } catch (reason) {
      setError(plainManagedEngineError(reason));
    } finally {
      setBusy(false);
    }
  };
  return <>
    <Button type="button" size="sm" variant="outline" disabled={disabled || busy} data-testid={`managed-engine-remove-${engine.engine}`} onClick={() => { setError(null); setOpen(true); }}>
      {engine.removalPending ? "Retry removal…" : "Remove…"}
    </Button>
    <Dialog open={open} onOpenChange={(next) => { if (!busy) setOpen(next); }}>
      <DialogContent>
        <DialogTitle>Remove Orvlet's {engine.name}?</DialogTitle>
        <DialogDescription>
          Orvlet will stop its own engine and remove the current{engine.previous ? " and previous" : ""} managed builds.
          Model files, model selection, logs and externally installed engines are kept. Removal cannot be undone.
          {engine.engine === "comfyui"
            ? engine.current?.treeSha256
              ? "ComfyUI models, workflows, custom nodes and settings are preserved while managed code is removed."
              : "Legacy unsealed ComfyUI removal is unavailable because its installation may contain user data."
            : null}
          {engine.engine === "omlx" ? "oMLX models, settings, home, caches and notices in the managed folder are retained." : null}
          {engine.engine === "ollama" ? "Ollama models and home data in the managed folder are retained." : null}
        </DialogDescription>
        <p className="text-ui-sm text-foreground-subtle">{[engine.current, engine.previous].filter(Boolean).map((build) => `${build!.tag} (${build!.revision})`).join(" · ")}</p>
        {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="managed-engine-remove-dismiss" onClick={() => setOpen(false)}>Cancel</Button>
          <Button type="button" size="sm" variant="destructive" disabled={disabled || busy} data-testid="managed-engine-remove-confirm" onClick={() => void remove()}>{busy ? "Removing…" : "Remove managed builds"}</Button>
        </div>
      </DialogContent>
    </Dialog>
  </>;
}
