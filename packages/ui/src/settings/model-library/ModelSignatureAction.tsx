import { useEffect, useRef, useState } from "react";
import { ShieldCheckIcon } from "lucide-react";
import type { ModelSignatureView } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog.js";
import { useServices } from "@/hooks/useServices.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { describe } from "@/settings/local-models/localModelsShared.js";

export function ModelSignatureAction({
  model = "*",
  variant = "outline",
  size,
  onChanged,
}: {
  model?: string;
  variant?: "outline" | "ghost";
  size?: "sm" | "default";
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <Button
      size={size ?? (model === "*" ? "default" : "sm")}
      variant={variant}
      onClick={() => setOpen(true)}
    >
      <ShieldCheckIcon className="size-3.5" aria-hidden="true" />
      {model === "*" ? "Verify signatures…" : "Signature"}
    </Button>
    {open ? <ModelSignatureDialog model={model} onClose={() => setOpen(false)} onChanged={onChanged} /> : null}
  </>;
}

/** Dialog state is a temporary projection of native publisher trust. */
export function ModelSignatureDialog({ model, onClose, onChanged }: { model: string; onClose: () => void; onChanged: () => void }) {
  const { providerSettingsService } = useServices();
  const confirm = useConfirmDialog();
  const [view, setView] = useState<ModelSignatureView | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const epoch = useRef(0);
  useEffect(() => {
    const current = ++epoch.current;
    setBusy(true); setView(null); setError(null);
    void providerSettingsService.modelSignature({ model }).then((result) => {
      if (epoch.current === current) { setView(result); setBusy(false); }
    }).catch((reason: unknown) => {
      if (epoch.current === current) { setError(describe(reason)); setBusy(false); }
    });
    return () => { ++epoch.current; };
  }, [model, providerSettingsService]);
  async function decide(fingerprint: string, decision: "trusted" | "revoked") {
    const accepted = await confirm({
      title: decision === "trusted" ? "Trust this publisher fingerprint?" : "Revoke this publisher fingerprint?",
      description: decision === "trusted"
        ? `Compare this SHA-256 fingerprint through an independent trusted channel: ${fingerprint}. The publisher label is self-declared. This permits signed models from this key and unloads resident models.`
        : `Revoke ${fingerprint}? Signed models from this key will be blocked and resident models unloaded. Model files are preserved.`,
      confirmLabel: decision === "trusted" ? "Trust fingerprint" : "Revoke fingerprint",
    });
    if (!accepted) return;
    const current = ++epoch.current;
    setBusy(true); setError(null);
    try {
      const result = await providerSettingsService.modelSignature({ model, signatureFingerprint: fingerprint, signatureDecision: decision });
      if (epoch.current === current) { setView(result); onChanged(); }
    } catch (reason) { if (epoch.current === current) setError(describe(reason)); }
    finally { if (epoch.current === current) setBusy(false); }
  }
  return <Dialog open onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
    <DialogContent className="max-h-[85vh] overflow-y-auto">
      <DialogTitle>{model === "*" ? "Publisher trust" : "Model signature"}</DialogTitle>
      <DialogDescription>Ed25519 signatures identify a key and verify artifact integrity. Publisher labels are self-declared. Unsigned models remain supported.</DialogDescription>
      {busy ? <p className="text-ui-sm text-foreground-subtle" role="status">Verifying local artifacts…</p> : null}
      {error ? <p className="text-ui-sm text-destructive" role="alert">{error}</p> : null}
      {view ? <div className="space-y-3 text-ui-sm">
        {model !== "*" ? <>
          <p>Signature status: <strong>{view.status}</strong> · {view.allowed ? "Loading allowed by signature policy" : "Loading blocked by signature policy"}</p>
          <p>{view.detail}</p>
          {view.publisher ? <p>Publisher label: {view.publisher}</p> : null}
          {view.fingerprint ? <>
            <p className="break-all font-mono">SHA-256 fingerprint: {view.fingerprint}</p>
            <p>{view.coveredFiles} artifacts verified</p>
            {view.status === "unknown" || view.status === "revoked" ? <Button disabled={busy} onClick={() => void decide(view.fingerprint!, "trusted")}>Trust fingerprint</Button> : null}
          </> : null}
        </> : <p>{view.detail}</p>}
        <h3 className="text-ui-sm font-medium">Local publisher decisions</h3>
        {view.publishers.length === 0 ? <p>No publisher fingerprints have been trusted.</p> : view.publishers.map((publisher) => <div key={publisher.fingerprint} className="space-y-1 rounded-lg border p-3">
          <p>{publisher.label} · {publisher.decision}</p>
          <p className="break-all font-mono">{publisher.fingerprint}</p>
          {publisher.decision === "trusted" ? <Button variant="outline" size="sm" disabled={busy} onClick={() => void decide(publisher.fingerprint, "revoked")}>Revoke fingerprint</Button> : null}
        </div>)}
      </div> : null}
      <Button variant="outline" disabled={busy} onClick={onClose}>Close</Button>
    </DialogContent>
  </Dialog>;
}
