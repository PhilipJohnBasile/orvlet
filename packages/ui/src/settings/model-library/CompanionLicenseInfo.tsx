import type { OrvletEngineCompanionLicense } from "@orvlet/shared/orvlet-engine";
import { ExternalLinkIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { licenseLabel } from "./modelLibraryShared.js";

/** Admission stays in the native download owner; the dialog owns the user's draft acceptance. */
export function CompanionLicenseInfo({ terms, kind, accepted, onAccepted, onOpenLink }: {
  terms: OrvletEngineCompanionLicense; kind: string; accepted: boolean;
  onAccepted(value: boolean): void; onOpenLink(url: string): void;
}) {
  const family = ({ dspark: "DSpark", dflash2: "DFlash 2", eagle3: "EAGLE-3" } as Record<string, string>)[kind] ?? "Unclassified draft package";
  return <section className="space-y-2 rounded-lg border border-border px-3 py-2" aria-label="Companion license" data-testid="model-library-companion-license">
    <p className="text-ui-base font-medium text-foreground">Companion package — {family}: {licenseLabel(terms.license)}</p>
    <p className="text-ui-sm text-foreground-subtle">{terms.scope === "repository" ? "Repository-level terms; no separate companion license declaration was found." : terms.scope === "companion-card" ? "Declared by the companion's own model card." : "Separate companion license files are retained; their terms need review."} {terms.license.summary}</p>
    <p className="text-ui-sm text-foreground-subtle">Family declaration only. Runtime compatibility, correctness and speed remain unverified.</p>
    {terms.license.link ? <Button type="button" size="xs" variant="link" onClick={() => onOpenLink(terms.license.link ?? "")}>Read companion terms<ExternalLinkIcon aria-hidden="true" /></Button> : null}
    {terms.license.requiresAcceptance ? <label className="flex items-center gap-2 text-ui-sm text-foreground"><Checkbox checked={accepted} onCheckedChange={value => onAccepted(value === true)} data-testid="model-library-accept-companion-license" />I have read and accept the companion package terms</label> : null}
  </section>;
}
