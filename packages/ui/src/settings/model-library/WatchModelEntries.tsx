// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Model library → Browse: models from the October 2026 open-model watch (rows 2714–2716,
 * specs/model-watch-oct-2026.md). Each shows its licence terms and this Mac's fit verdict. An adapter without its
 * base model present is refused with the reason; no card starts a download or a run.
 */
import { watchModelFit, adapterRunDecision, watchModelInstalled, WATCH_MODELS, type OrvletEngineModel, type WatchModel } from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { StatusDot } from "@/settings/StatusDot.js";
import { LargeModelVerdict } from "./LargeModelVerdict.js";
import { formatBytes, licenseLabel, licenseTone } from "./modelLibraryShared.js";

function WatchModelEntry({ model, installed, base, memoryTotalBytes, freeDiskBytes }: {
  model: WatchModel;
  installed: boolean;
  base: ReturnType<typeof adapterRunDecision>;
  memoryTotalBytes: number | undefined;
  freeDiskBytes: number | undefined;
}) {
  const estimate = watchModelFit(model, { totalMemoryBytes: memoryTotalBytes, freeDiskBytes });
  const memoryLabel = memoryTotalBytes !== undefined ? `${Math.round(memoryTotalBytes / 1024 ** 3)} GB` : undefined;
  return (
    <SettingsGroupCard>
      <div className="space-y-2 px-4 py-3" data-testid="watch-model-entry" data-model={model.id} data-installed={installed} data-verdict={estimate.verdict}>
        <div className="text-ui-base font-medium text-foreground">{model.name}</div>
        <p className="text-ui-sm text-foreground-subtle">{model.summary}</p>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline" title={model.license.summary}>
            <StatusDot tone={licenseTone(model.license)} />
            {licenseLabel(model.license)}
          </Badge>
          <Badge variant="outline">About {formatBytes(model.totalBytes)}</Badge>
          <Badge variant="outline">{model.task}</Badge>
          {model.baseModelId ? <Badge variant="outline">Adapter</Badge> : null}
          <Badge variant={installed ? "default" : "secondary"}>{installed ? "In the models folder" : "Recognised, not installed"}</Badge>
        </div>
        <p className="text-ui-sm text-foreground-subtle" data-testid="watch-model-license">{model.license.name}: {model.license.summary}</p>
        <LargeModelVerdict estimate={estimate} machineLabel={memoryLabel} />
        {!base.ok ? <p className="text-ui-sm text-destructive" data-testid="watch-model-refusal">{base.reason}</p> : null}
        <p className="text-ui-sm text-foreground-subtle">{model.engineSupport}</p>
        {model.engineRoute ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid="watch-model-route" data-ready={installed}>
            {installed ? `Ready: Settings > Media > Create lists "${model.engineRoute.label}".` : `Not ready: put the weights in the models folder as ${model.repository.replace("/", "--")} to use "${model.engineRoute.label}".`}
          </p>
        ) : null}
        <p className="text-ui-sm text-foreground-subtle">{model.sizeSource}</p>
      </div>
    </SettingsGroupCard>
  );
}

export function WatchModelEntries({ models, memoryTotalBytes, freeDiskBytes }: { models: readonly OrvletEngineModel[]; memoryTotalBytes: number | undefined; freeDiskBytes?: number }) {
  const installedIds = new Set(WATCH_MODELS.filter((model) => watchModelInstalled(model, models)).map((model) => model.id));
  return (
    <>
      {WATCH_MODELS.map((model) => (
        <WatchModelEntry key={model.id} model={model} installed={installedIds.has(model.id)} base={adapterRunDecision(model, installedIds)} memoryTotalBytes={memoryTotalBytes} freeDiskBytes={freeDiskBytes} />
      ))}
    </>
  );
}
