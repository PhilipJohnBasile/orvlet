import type { OrvletEngineStatus } from "@orvlet/shared";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { loadedAsymmetricKVLabel } from "@/settings/local-models/engineRuntimeShared.js";
import { EngineW4a8Receipt } from "@/settings/local-models/EngineW4a8Receipt.js";
import { formatBytes } from "./modelLibraryShared.js";
import { EngineSiliconDetails } from "./EngineSiliconDetails.js";

export function EngineRuntimeTelemetry({ status }: { status?: OrvletEngineStatus | null }) {
  if (!status) return null;
  const { model, batching } = status;
  const w4a8 = model?.w4a8Prefill ?? status.w4a8Prefill;
  const fused = model?.fusedDecode;
  const smelt = model?.smelt;
  const vision = model?.visionResidency;
  const asym = model ? loadedAsymmetricKVLabel(model) : undefined;
  if (!status.chip && !batching && !asym && !w4a8?.optedIn && !fused && !smelt && !vision && !model?.observedKVPrecision) return null;
  return (
    <SettingsGroupCard>
      <div className="space-y-2 px-4 py-3 text-ui-sm text-foreground-subtle">
        <p className="text-ui-base font-medium text-foreground">Engine runtime</p>
        {asym ? <p>Asymmetric KV cache · {asym}</p> : null}
        <EngineW4a8Receipt receipt={w4a8} />
        {batching ? <p data-testid="engine-batching-telemetry">
          Continuous batching · {batching.running}/{batching.slots} running · {batching.waiting} waiting · {batching.peak} peak
          {batching.steps > 0 ? ` · ${batching.sharedSteps}/${batching.steps} shared steps` : ""}
          {batching.sharesPrefixes ? ` · ${batching.sharedPromptTokens} shared prompt tokens` : ""}
          {batching.kvPool ? ` · ${batching.kvPool.usedCells}/${batching.kvPool.poolTokens} KV cells in use, ${batching.kvPool.pagedOut} paged out` : ""}
        </p> : null}
        {vision ? <p>Vision encoder · {vision.state} · {formatBytes(vision.residentBytes)} resident · {vision.loadCount} loads</p> : null}
        {smelt ? <p>Smelt · {smelt.share}% expert share · {smelt.residentExperts}/{smelt.totalExperts} resident experts</p> : null}
        {fused ? (
          <details>
            <summary className="cursor-pointer">Fused one-token decode · {fused.fusedForwards} fused forwards · {fused.baseForwards} base forwards</summary>
            <ul className="space-y-1 pt-1">
              {fused.kernels.map((kernel) => <li key={kernel.name} className="break-all font-mono">{kernel.name} · SHA-256 {kernel.sha256}</li>)}
            </ul>
          </details>
        ) : null}
        <EngineSiliconDetails status={status} />
      </div>
    </SettingsGroupCard>
  );
}
