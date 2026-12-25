import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletEngineSupervisorState } from "@orvlet/shared/orvlet-engine";
import { EngineLoadProgress } from "../../packages/ui/src/settings/local-models/EngineLoadProgress.js";
import { describeEngineLoad } from "../../packages/ui/src/settings/local-models/orvletEngineShared.js";
declare global {
  interface Window {
    loadProgressFixture: {
      state(): Promise<OrvletEngineSupervisorState>;
      cancel(model: string): Promise<OrvletEngineSupervisorState>;
    };
  }
}
// The card's own view model and component, fed by the real Main supervisor every 150 ms (the card
// polls every 500 ms; faster here so a sub-second load is still observed).
function Fixture() {
  const [state, setState] = useState<OrvletEngineSupervisorState>();
  const [cancelling, setCancelling] = useState(false);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const next = await window.loadProgressFixture.state();
      if (!disposed) setState(next);
      if (!disposed) timer = setTimeout(() => void poll(), 150);
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, []);
  const view = describeEngineLoad(state?.process === "running" ? state.loadProgress : undefined);
  return (
    <main>
      <h1>Orvlet Engine load progress · isolated native acceptance</h1>
      <p data-testid="fixture-process">{state?.process ?? "…"}</p>
      {view ? (
        <EngineLoadProgress
          view={view}
          cancelling={cancelling}
          onCancel={() => {
            setCancelling(true);
            void window.loadProgressFixture.cancel(view.model).finally(() => setCancelling(false));
          }}
        />
      ) : (
        <p data-testid="fixture-idle">No load in progress.</p>
      )}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
