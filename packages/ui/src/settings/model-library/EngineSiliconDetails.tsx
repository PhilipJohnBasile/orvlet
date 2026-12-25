import type { OrvletEngineStatus } from "@orvlet/shared";

const enabled = (value: boolean) => value ? "Yes" : "No";

export function EngineSiliconDetails({ status }: { status?: OrvletEngineStatus | null }) {
  const chip = status?.chip;
  const silicon = chip?.hardwareCapabilities;
  const observed = status?.model?.observedKVPrecision;
  if (!chip && !observed) return null;
  const fields = silicon ? [
    ["Top CPU cluster", silicon.perfLevel0Name ?? chip?.perfLevel0Name ?? "Not reported"],
    ["Super cores", silicon.superCores.toLocaleString()],
    ["SME2", enabled(silicon.sme2)],
    ["SME2.1", enabled(silicon.sme2p1)],
    ["Apple GPU family 10", enabled(silicon.supportsApple10)],
    ["Metal 4", enabled(silicon.supportsMetal4)],
    ["Metal 4.1 tensor formats", silicon.metal41TensorFormats.join(", ") || "None reported"],
    ["MLX NAX active", enabled(silicon.mlxNAXActive)],
    ["llama.cpp Metal tensor ops", enabled(silicon.llamaMetalTensorOps)],
    ["TF32 enabled", enabled(silicon.tf32Enabled)],
  ] : [];
  return (
    <details className="mt-2 border-t border-border pt-2 text-ui-sm">
      <summary className="cursor-pointer font-medium text-foreground">Silicon capabilities &amp; KV precision</summary>
      <div className="mt-2 space-y-2 text-foreground-subtle">
        {fields.length ? (
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1">
            {fields.map(([name, value]) => (
              <div key={name} className="contents"><dt>{name}</dt><dd className="break-words text-foreground">{value}</dd></div>
            ))}
          </dl>
        ) : <p>Live silicon probes are unavailable.</p>}
        {observed ? (
          <div className="space-y-1">
            <p>Observed after a serial MLX request with {observed.outputTokens.toLocaleString()} output tokens.</p>
            <div className="max-h-48 overflow-auto" role="region" tabIndex={0} aria-label="Observed KV precision by layer">
              <table className="w-full text-left tabular-nums">
                <thead><tr><th scope="col">Layer</th><th scope="col">Key dtype</th><th scope="col">Value dtype</th><th scope="col">Offset</th></tr></thead>
                <tbody>{observed.layers.map((layer) => (
                  <tr key={layer.index}><td>{layer.index}</td><td>{layer.keyDType}</td><td>{layer.valueDType}</td><td>{layer.offset}</td></tr>
                ))}</tbody>
              </table>
            </div>
          </div>
        ) : <p>Per-layer KV precision has not been observed for this load.</p>}
      </div>
    </details>
  );
}
