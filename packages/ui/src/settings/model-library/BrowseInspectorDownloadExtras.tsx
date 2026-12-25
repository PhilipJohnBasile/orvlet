// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * License gate, companion drafter license, vision projector toggle, and collapsible run plan +
 * file list inside BrowseInspectorDownloadCard.
 */
import { ChevronDownIcon, ExternalLinkIcon } from "lucide-react";
import type {
  OrvletEngineGgufVariant,
  OrvletEngineModelDetails,
  OrvletEngineSupervisorState,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { StatusDot } from "@/settings/StatusDot.js";
import { CompanionLicenseInfo } from "./CompanionLicenseInfo.js";
import { MeasuredQuantChoice } from "./MeasuredQuantChoice.js";
import { ModelDownloadFiles } from "./ModelDownloadFiles.js";
import { ModelRunPlan, type ModelRunPlanSelection } from "./ModelRunPlan.js";
import {
  formatBytes,
  licenseLabel,
  licenseTone,
  type EstimateContext,
} from "./modelLibraryShared.js";

type HubFile = OrvletEngineModelDetails["files"][number];

export function BrowseInspectorDownloadExtras({
  repositoryId,
  details,
  chosen,
  chosenProjector,
  withProjector,
  onWithProjectorChange,
  optionalFiles,
  requiredLicensePaths,
  isPicked,
  onToggleFile,
  accepted,
  onAcceptedChange,
  companionAcceptanceKey,
  onCompanionAcceptanceKeyChange,
  downloadBytes,
  memoryTotalBytes,
  freeDiskBytes,
  engine,
  estimateContext,
  onPlanChange,
  onDetailsUpdated,
  onOpenExternal,
}: {
  repositoryId: string;
  details: OrvletEngineModelDetails;
  chosen: OrvletEngineGgufVariant | undefined;
  chosenProjector: HubFile | null;
  withProjector: boolean;
  onWithProjectorChange: (value: boolean) => void;
  optionalFiles: readonly HubFile[];
  requiredLicensePaths: ReadonlySet<string>;
  isPicked: (path: string) => boolean;
  onToggleFile: (path: string) => void;
  accepted: boolean;
  onAcceptedChange: (value: boolean) => void;
  companionAcceptanceKey: string | null;
  onCompanionAcceptanceKeyChange: (key: string | null) => void;
  downloadBytes: number;
  memoryTotalBytes: number | undefined;
  freeDiskBytes?: number;
  engine?: OrvletEngineSupervisorState;
  estimateContext: EstimateContext;
  onPlanChange: (selection: ModelRunPlanSelection) => void;
  onDetailsUpdated: (next: OrvletEngineModelDetails) => void;
  onOpenExternal: (url: string) => void;
}) {
  const license = details.license;
  const needsAcceptance = license.requiresAcceptance === true;
  const companionTerms = details.drafter?.licenseEvidence;
  const companionAccepted = Boolean(companionTerms && companionAcceptanceKey === companionTerms.acceptanceKey);

  return (
    <>
      {needsAcceptance || license.category === "restrictive" || license.category === "non-commercial" ? (
        <div
          className="space-y-1.5 rounded-lg border border-border/80 bg-background/75 px-3 py-2"
          data-testid="model-library-license-box"
          data-category={license.category}
        >
          <div className="flex flex-wrap items-center gap-2 text-ui-xs font-medium text-foreground">
            <StatusDot tone={licenseTone(license)} />
            <span>License: {licenseLabel(license)}</span>
            {license.link ? (
              <Button
                type="button"
                size="xs"
                variant="link"
                onClick={() => onOpenExternal(license.link ?? "")}
              >
                Read license
                <ExternalLinkIcon aria-hidden="true" />
              </Button>
            ) : null}
          </div>
          <p className="text-ui-xs text-foreground-subtle">{license.summary}</p>
          {needsAcceptance ? (
            <label className="flex items-center gap-2 text-ui-xs font-medium text-foreground">
              <Checkbox
                checked={accepted}
                onCheckedChange={(checked) => onAcceptedChange(checked === true)}
                data-testid="model-library-accept-license"
              />
              I have read and accept this license
            </label>
          ) : null}
        </div>
      ) : null}

      {companionTerms ? (
        <CompanionLicenseInfo
          kind={details.drafter?.kind ?? "unclassified"}
          terms={companionTerms}
          accepted={companionAccepted}
          onAccepted={(value) => onCompanionAcceptanceKeyChange(value ? companionTerms.acceptanceKey : null)}
          onOpenLink={onOpenExternal}
        />
      ) : null}

      {chosenProjector ? (
        <label className="flex items-center gap-2 text-ui-xs text-foreground">
          <Checkbox
            checked={withProjector}
            onCheckedChange={(checked) => onWithProjectorChange(checked === true)}
            data-testid="model-library-with-projector"
          />
          Download vision projector ({chosenProjector.path.split("/").at(-1)}, {formatBytes(chosenProjector.size)})
        </label>
      ) : null}

      <details className="group rounded-lg border border-border/70 bg-background/60 px-3 py-2">
        <summary className="flex cursor-pointer list-none items-center justify-between text-ui-xs font-medium text-foreground-subtle hover:text-foreground">
          <span>Run plan, quantization advice & repository files ({details.files.length})</span>
          <ChevronDownIcon className="size-3.5 transition-transform group-open:rotate-180" aria-hidden="true" />
        </summary>
        <div className="mt-2.5 space-y-2.5">
          <ModelRunPlan
            onDetailsUpdated={onDetailsUpdated}
            downloadBytes={downloadBytes}
            onPlanChange={onPlanChange}
            details={details}
            engineGeneration={engine?.process === "running" ? engine.generation : undefined}
            variantName={chosen?.name}
            budgetBytes={engine?.status?.memory?.budgetBytes}
            totalMemoryBytes={memoryTotalBytes}
            freeDiskBytes={freeDiskBytes}
            estimateContext={estimateContext}
          />
          <MeasuredQuantChoice repositoryId={repositoryId} />
          <ModelDownloadFiles
            required={(path) => requiredLicensePaths.has(path)}
            format={details.format}
            files={optionalFiles}
            requiredCount={chosen?.files.length ?? 0}
            picked={isPicked}
            onToggle={onToggleFile}
          />
        </div>
      </details>
    </>
  );
}
