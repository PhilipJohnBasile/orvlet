/**
 * Install/Update preview + companion-terms consent dialog and Remove confirmation dialog for
 * model acceleration components (specs/acceleration-component-provenance-row3250.md).
 */
import { useEffect, useState } from "react";
import { ExternalLinkIcon, Loader2Icon } from "lucide-react";
import type {
  AccelerationComponentInstallPreview,
  AccelerationComponentStatus,
} from "@orvlet/shared/acceleration-components";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import {
  plainAccelerationError,
  type AccelerationComponentsController,
} from "./useAccelerationComponents.js";

function formatMiB(bytes: number): string {
  return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
}

export function InstallComponentDialog({
  controller,
  component,
  onClose,
}: {
  controller: AccelerationComponentsController;
  component: AccelerationComponentStatus;
  onClose: () => void;
}) {
  const platform = useOptionalPlatform();
  const [preview, setPreview] = useState<AccelerationComponentInstallPreview | null>(null);
  const [accepted, setAccepted] = useState(component.consentAccepted);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const api = controller.api;

  useEffect(() => {
    let disposed = false;
    setPreview(null);
    setError(null);
    void api
      .preview({ componentId: component.id, channel: component.channel })
      .then((next) => {
        if (!disposed) setPreview(next);
      })
      .catch((reason: unknown) => {
        if (!disposed) setError(plainAccelerationError(reason));
      });
    return () => {
      disposed = true;
    };
  }, [api, component.id, component.channel]);

  const toggleConsent = async (checked: boolean) => {
    const terms = component.companionTerms;
    if (!terms) return;
    setBusy(true);
    setError(null);
    try {
      await controller.run((client) =>
        client.recordConsent({
          componentId: component.id,
          acceptanceKey: terms.acceptanceKey,
          accepted: checked,
        }),
      );
      setAccepted(checked);
      setPreview(await api.preview({ componentId: component.id, channel: component.channel }));
    } catch (reason) {
      setError(plainAccelerationError(reason));
    } finally {
      setBusy(false);
    }
  };

  const confirmInstall = async () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      await controller.run((client) =>
        client.install({
          componentId: component.id,
          revision: preview.release.revision,
          channel: preview.channel,
          ...(preview.companionTerms.requiresConsent && accepted
            ? { acceptConsentKey: preview.companionTerms.acceptanceKey }
            : {}),
        }),
      );
      onClose();
    } catch (reason) {
      setError(plainAccelerationError(reason));
    } finally {
      setBusy(false);
    }
  };

  const action = preview?.kind === "swap" ? "Switch" : preview?.kind === "update" ? "Update" : "Install";
  const needsConsent = component.companionTerms?.requiresConsent;

  return (
    <Dialog open onOpenChange={(open) => (!open && !busy ? onClose() : undefined)}>
      <DialogContent className="max-w-2xl space-y-3" data-testid="acceleration-component-preview-dialog">
        <DialogTitle>
          {action} {component.name}
        </DialogTitle>
        <DialogDescription>
          Review companion package terms, SHA-256 verification digest, and install folder before proceeding.
        </DialogDescription>
        {!preview && !error ? (
          <p role="status" className="text-ui-sm text-foreground-subtle">
            Preparing preview…
          </p>
        ) : null}
        {preview ? (
          <div className="space-y-3 text-ui-sm">
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              <dt className="text-foreground-subtle">Release</dt>
              <dd className="font-mono text-foreground" data-testid="acceleration-preview-version">
                {preview.release.version} ({preview.channel}) · {preview.release.revision.slice(0, 12)}
              </dd>
              <dt className="text-foreground-subtle">SHA-256</dt>
              <dd className="break-all font-mono text-ui-xs text-foreground" data-testid="acceleration-preview-sha256">
                {preview.release.artifactSha256}
              </dd>
              <dt className="text-foreground-subtle">Source</dt>
              <dd className="break-all font-mono text-ui-xs text-foreground-subtle">{preview.sourceUrl}</dd>
              <dt className="text-foreground-subtle">Disk</dt>
              <dd className="text-foreground">About {formatMiB(preview.diskEstimateBytes)}</dd>
            </dl>
            <section
              className="space-y-2 rounded-lg border border-border bg-surface px-3 py-2"
              aria-label="Companion terms"
              data-testid="acceleration-companion-terms-box"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-ui-base font-medium text-foreground">
                  Companion terms: {preview.companionTerms.licenseId}
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="link"
                  onClick={() => void platform?.openExternal(preview.companionTerms.url)}
                >
                  Read terms
                  <ExternalLinkIcon aria-hidden="true" />
                </Button>
              </div>
              <p className="text-ui-sm text-foreground-subtle">{preview.companionTerms.summary}</p>
              <p className="break-all font-mono text-ui-xs text-foreground-subtle">
                Terms receipt: {preview.companionTerms.termsVersion} · {preview.companionTerms.acceptanceKey.slice(0, 16)}
              </p>
              {needsConsent ? (
                <label className="flex items-center gap-2 text-ui-sm font-medium text-foreground">
                  <Checkbox
                    checked={accepted}
                    disabled={busy}
                    data-testid="acceleration-accept-terms-checkbox"
                    onCheckedChange={(checked) => void toggleConsent(checked === true)}
                  />
                  I have read and accept {component.name}&apos;s separate companion terms
                </label>
              ) : null}
            </section>
            <ul className="space-y-1 text-ui-sm text-foreground-subtle">
              {preview.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
            {preview.blockers.map((blocker) => (
              <p key={blocker} role="alert" className="text-ui-sm text-destructive">
                {blocker}
              </p>
            ))}
          </div>
        ) : null}
        {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy || !preview || preview.blockers.length > 0 || (needsConsent && !accepted)}
            data-testid="acceleration-preview-confirm"
            onClick={() => void confirmInstall()}
          >
            {busy ? <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" /> : null}
            {action}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function RemoveComponentDialog({
  controller,
  component,
  onClose,
}: {
  controller: AccelerationComponentsController;
  component: AccelerationComponentStatus;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await controller.run((api) => api.remove({ componentId: component.id }));
      onClose();
    } catch (reason) {
      setError(plainAccelerationError(reason));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => (!open && !busy ? onClose() : undefined)}>
      <DialogContent data-testid="acceleration-component-remove-dialog">
        <DialogTitle>Remove {component.name}?</DialogTitle>
        <DialogDescription>
          Orvlet will remove {component.name}&apos;s managed component builds while keeping all target models,
          settings, and companion terms receipts intact.
        </DialogDescription>
        {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={busy}
            data-testid="acceleration-remove-confirm"
            onClick={() => void confirm()}
          >
            {busy ? "Removing…" : "Remove component"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
