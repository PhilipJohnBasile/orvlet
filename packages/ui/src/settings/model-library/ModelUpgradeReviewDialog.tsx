import { useState } from "react";
import type { OrvletEngineUpgradeReview } from "@orvlet/shared/orvlet-engine";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { CompanionLicenseInfo } from "./CompanionLicenseInfo.js";
import { formatBytes, licenseLabel } from "./modelLibraryShared.js";

export function ModelUpgradeReviewDialog({ review, busy, onClose, onUpgrade }: {
  review: OrvletEngineUpgradeReview;
  busy: boolean;
  onClose: () => void;
  onUpgrade: (companionAcceptance?: string) => void;
}) {
  const { installed, details } = review;
  const platform = usePlatform();
  const [licenseAccepted, setLicenseAccepted] = useState(false);
  const [companionAccepted, setCompanionAccepted] = useState(false);
  const terms = details.drafter?.licenseEvidence;
  const candidate = installed.revision !== details.revision;
  const gated = details.license.requiresAcceptance;
  const companionGated = terms?.license.requiresAcceptance === true;
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Review model revision</DialogTitle>
          <DialogDescription>
            {installed.repository} · {installed.source === "huggingface" ? "Hugging Face" : "ModelScope"}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-ui-sm">
          <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1">
            <dt className="text-foreground-subtle">Installed revision</dt><dd className="break-all font-mono">{installed.revision}</dd>
            <dt className="text-foreground-subtle">Hub revision</dt><dd className="break-all font-mono">{details.revision}</dd>
            <dt className="text-foreground-subtle">Declared files</dt><dd>{formatBytes(details.totalBytes)}</dd>
            <dt className="text-foreground-subtle">License</dt><dd>{licenseLabel(details.license)}</dd>
          </dl>
          {installed.variant ? <p className="break-words text-foreground-subtle">GGUF variant {installed.variant}{installed.withProjector ? " · includes vision projector" : ""}</p> : null}
          {review.unavailableReason ? <p role="alert" className="text-destructive">{review.unavailableReason}</p> : null}
          {details.license.summary ? <p className="text-foreground-subtle">{details.license.summary}</p> : null}
          {details.license.link ? <Button type="button" variant="link" size="sm"
            onClick={() => void platform.openExternal(details.license.link!)}>Read license terms</Button> : null}
          {!candidate ? <p>This model already has the current hub revision.</p> : (
            <>
              <p>The Engine verifies the new files before switching revisions and keeps the previous revision as a backup.</p>
              {gated ? <label className="flex items-center gap-2">
                <Checkbox checked={licenseAccepted} onCheckedChange={(checked) => setLicenseAccepted(checked === true)} />
                I have read and accept the model terms
              </label> : null}
              {terms ? <CompanionLicenseInfo terms={terms} kind={details.drafter?.kind ?? "unclassified"} accepted={companionAccepted}
                onAccepted={setCompanionAccepted} onOpenLink={(url) => void platform.openExternal(url)} /> : null}
              {details.drafter && !terms ? <p>Companion license evidence is unavailable for this revision.</p> : null}
            </>
          )}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Close</Button>
          {candidate ? <Button type="button" disabled={busy || Boolean(review.unavailableReason) || (gated && !licenseAccepted) || (companionGated && !companionAccepted) || Boolean(details.drafter && !terms)}
            onClick={() => onUpgrade(companionAccepted ? terms?.acceptanceKey : undefined)}>
            Download reviewed revision
          </Button> : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
