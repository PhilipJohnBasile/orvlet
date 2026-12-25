import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletEngineModel, OrvletEngineQuantizationMatrixReceipt } from "@orvlet/shared/orvlet-engine";
import { QuantizationTradeoffMatrix } from "../../packages/ui/src/settings/local-models/QuantizationTradeoffMatrix.v153Row1336.js";
declare global {
  interface Window {
    quantizationMatrixFixture: {
      view(): Promise<{ running: boolean; models: readonly OrvletEngineModel[] }>;
      compare(modelIds: readonly string[]): Promise<OrvletEngineQuantizationMatrixReceipt>;
    };
  }
}
// The Settings card's real matrix component, fed by the real Main supervisor's model list and
// comparing through the real provider-settings operation, Host bridge and Main request router.
function Fixture() {
  const [view, setView] = useState<{ running: boolean; models: readonly OrvletEngineModel[] }>();
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const next = await window.quantizationMatrixFixture.view();
      if (!disposed) setView(next);
      // Main publishes the model list after the engine starts; keep reading until it arrives.
      if (!disposed && (!next.running || next.models.length === 0)) timer = setTimeout(() => void poll(), 200);
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, []);
  return (
    <main>
      <h1>Orvlet Engine quantization trade-offs · isolated native acceptance</h1>
      <p data-testid="fixture-engine">{view ? (view.running ? "running" : "stopped") : "…"}</p>
      {view ? (
        <QuantizationTradeoffMatrix
          models={view.models}
          engineRunning={view.running}
          onCompare={(selection) =>
            window.quantizationMatrixFixture.compare([selection.Q4_K_M, selection.Q8_0, selection.BF16])
          }
        />
      ) : null}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
