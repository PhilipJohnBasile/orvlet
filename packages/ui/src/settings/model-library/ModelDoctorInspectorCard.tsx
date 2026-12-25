import { memo, useMemo, useState } from "react";
import { CheckCircle2Icon, AlertTriangleIcon, FolderOpenIcon } from "lucide-react";
import type { OrvletEngineMonitorView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { formatBytes, formatTokens } from "./modelLibraryShared.js";

export type ModelDoctorTab = "doctor" | "inspector" | "cache";

export interface DoctorCheckRow {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

export function buildModelDoctorChecks(view: OrvletEngineMonitorView | undefined): DoctorCheckRow[] {
  const state = view?.state;
  const status = view?.snapshot?.status ?? state?.status;
  const checks: DoctorCheckRow[] = [];

  const running = state?.process === "running";
  checks.push({
    id: "engine-reachable",
    label: "Local engine reachability",
    ok: running,
    detail: running
      ? `Listening on 127.0.0.1:${state.port ?? "?"}${state.version ? ` (v${state.version})` : ""}`
      : "Engine is currently stopped. Load a model in Local models to start it.",
  });

  const pressure = status?.conditions.memoryPressure ?? 0;
  checks.push({
    id: "memory-pressure",
    label: "Unified memory pressure",
    ok: pressure === 0,
    detail:
      pressure === 2
        ? "macOS reports critical memory pressure — unload unused models or lower context length."
        : pressure === 1
          ? "macOS reports elevated memory pressure — prefer Q4/4-bit quants or shorter KV cache."
          : status
            ? `${formatBytes(status.memory.availableBytes)} free against ${formatBytes(status.memory.budgetBytes)} engine budget.`
            : "No pressure signals reported.",
  });

  const hasHeadroom = status ? status.memory.availableBytes > 1024 ** 3 : true;
  checks.push({
    id: "ram-headroom",
    label: "Model load headroom",
    ok: hasHeadroom,
    detail: status
      ? hasHeadroom
        ? `Healthy headroom (${formatBytes(status.memory.availableBytes)} available).`
        : "Less than 1 GB headroom left; loading larger weights may fail or trigger swap."
      : "Start the engine to sample live unified memory headroom.",
  });

  return checks;
}

function ModelDoctorInspectorCardImpl({
  view,
  onReveal,
}: {
  view: OrvletEngineMonitorView | undefined;
  onReveal?: (path: string) => void;
}) {
  const [tab, setTab] = useState<ModelDoctorTab>("doctor");
  const status = view?.snapshot?.status ?? view?.state?.status;
  const model = status?.model;
  const checks = useMemo(() => buildModelDoctorChecks(view), [view]);

  return (
    <SettingsGroupCard>
      <div className="space-y-3 p-4" data-testid="model-doctor-inspector-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-ui-base font-medium text-foreground">Model utilities</p>
            <p className="text-ui-xs text-foreground-subtle">
              Diagnose load blockers, inspect active GGUF/MLX weights, and review local cache storage.
            </p>
          </div>
          <div className="inline-flex rounded-lg border border-border bg-surface p-0.5 text-ui-xs">
            {(
              [
                ["doctor", "Doctor"],
                ["inspector", "Inspector"],
                ["cache", "HF Cache"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                data-testid={`model-utility-tab-${id}`}
                onClick={() => setTab(id)}
                className={
                  tab === id
                    ? "rounded-md bg-background px-2.5 py-1 font-medium text-foreground shadow-2xs"
                    : "rounded-md px-2.5 py-1 text-foreground-subtle hover:text-foreground"
                }
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {tab === "doctor" ? (
          <ul className="space-y-2" data-testid="model-doctor-panel">
            {checks.map((check) => (
              <li
                key={check.id}
                className="flex items-start gap-2 rounded-lg border border-border/70 bg-surface/50 px-3 py-2 text-ui-xs"
              >
                {check.ok ? (
                  <CheckCircle2Icon className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden="true" />
                ) : (
                  <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
                )}
                <div className="min-w-0">
                  <p className="font-medium text-foreground">{check.label}</p>
                  <p className="text-foreground-subtle">{check.detail}</p>
                </div>
              </li>
            ))}
          </ul>
        ) : null}

        {tab === "inspector" ? (
          <div className="space-y-2 text-ui-xs" data-testid="model-inspector-panel">
            {model ? (
              <dl className="grid grid-cols-2 gap-2 rounded-lg border border-border/70 bg-surface/50 p-3 sm:grid-cols-3">
                <div>
                  <dt className="text-foreground-subtle">Model ID</dt>
                  <dd className="truncate font-mono text-foreground" title={model.id}>{model.id}</dd>
                </div>
                <div>
                  <dt className="text-foreground-subtle">Format</dt>
                  <dd className="font-mono text-foreground">{model.format.toUpperCase()}</dd>
                </div>
                <div>
                  <dt className="text-foreground-subtle">Context window</dt>
                  <dd className="font-mono tabular-nums text-foreground">{formatTokens(model.contextTokens)}</dd>
                </div>
                <div>
                  <dt className="text-foreground-subtle">KV precision</dt>
                  <dd className="font-mono text-foreground">{model.kvBits ?? 16}-bit</dd>
                </div>
                <div>
                  <dt className="text-foreground-subtle">Weight buffers</dt>
                  <dd className="font-mono tabular-nums text-foreground">
                    {formatBytes(status?.memory.modelTensorBytes ?? model.weightsBytes ?? 0)}
                  </dd>
                </div>
                <div>
                  <dt className="text-foreground-subtle">KV cache</dt>
                  <dd className="font-mono tabular-nums text-foreground">
                    {formatBytes(status?.memory.kvCacheBytes ?? 0)}
                  </dd>
                </div>
              </dl>
            ) : (
              <p className="rounded-lg border border-border/70 bg-surface/50 px-3 py-2 text-foreground-subtle">
                No active model loaded in Orvlet Engine. Load a GGUF or MLX model to inspect tensor and KV metadata.
              </p>
            )}
          </div>
        ) : null}

        {tab === "cache" ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-surface/50 px-3 py-2.5 text-ui-xs" data-testid="model-hf-cache-panel">
            <div className="space-y-0.5">
              <p className="font-medium text-foreground">Local Hugging Face & Engine model cache</p>
              <p className="text-foreground-subtle">
                {view?.snapshot?.logFile
                  ? `Engine log & cache root active. Reclaim unused weights from Model library → Library.`
                  : "Cached weights stay on this Mac and can be removed anytime from Model library → Library."}
              </p>
            </div>
            {typeof view?.snapshot?.logFile === "string" && onReveal ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  const target = view.snapshot?.logFile;
                  if (target) onReveal(target);
                }}
              >
                <FolderOpenIcon className="size-3.5" aria-hidden="true" />
                Reveal folder
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </SettingsGroupCard>
  );
}

export const ModelDoctorInspectorCard = memo(ModelDoctorInspectorCardImpl);
