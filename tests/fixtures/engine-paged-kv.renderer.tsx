// Row 1121: the card's real Load options component and load-request view model, fed by the real
// Main supervisor (specs/orvlet-engine-paged-kv-row-1121.md). Only the Load button and the status
// line are fixture code; they call the same engineLoadRequest and loadedModelDetails the card uses.
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletEngineModel, OrvletEngineSupervisorState } from "@orvlet/shared/orvlet-engine";
import { EngineLoadOptions } from "../../packages/ui/src/settings/local-models/EngineLoadOptions.js";
import {
  DEFAULT_ENGINE_LOAD_CHOICES,
  engineLoadRequest,
  loadedModelDetails,
  type EngineLoadChoices,
} from "../../packages/ui/src/settings/local-models/engineRuntimeShared.js";
declare global {
  interface Window {
    pagedKvFixture: {
      state(): Promise<OrvletEngineSupervisorState>;
      models(): Promise<OrvletEngineModel[]>;
      load(model: string, contextTokens: number | undefined, options: unknown): Promise<OrvletEngineSupervisorState>;
    };
  }
}
function Fixture() {
  const [state, setState] = useState<OrvletEngineSupervisorState>();
  const [models, setModels] = useState<OrvletEngineModel[]>([]);
  const [choices, setChoices] = useState<EngineLoadChoices>({ ...DEFAULT_ENGINE_LOAD_CHOICES, context: "16384" });
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    void window.pagedKvFixture.models().then((list) => !disposed && setModels(list));
    const poll = async () => {
      const next = await window.pagedKvFixture.state();
      if (!disposed) setState(next);
      if (!disposed) timer = setTimeout(() => void poll(), 200);
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, []);
  const model = models.find((entry) => entry.format === "mlx" && entry.id.startsWith("mlx-community/Qwen3-0.6B-4bit"));
  const loaded = state?.status?.model;
  return (
    <main>
      <h1>Orvlet Engine paged KV cache · isolated native acceptance</h1>
      <EngineLoadOptions choices={choices} chatModels={models} loadNote={note} onChange={setChoices} />
      <p data-testid="fixture-model">{model?.id ?? "no model"}</p>
      <button
        type="button"
        data-testid="fixture-load"
        disabled={!model || busy}
        onClick={() => {
          if (!model) return;
          const request = engineLoadRequest(model, choices, models);
          setNote(request.note ?? null);
          setBusy(true);
          void window.pagedKvFixture.load(model.id, request.contextTokens, request.options).finally(() => setBusy(false));
        }}
      >
        Load
      </button>
      <p data-testid="fixture-busy">{busy ? "loading" : "idle"}</p>
      <p data-testid="fixture-loaded">{loaded ? `${loaded.id} · ${loadedModelDetails(loaded).join(" · ")}` : "nothing loaded"}</p>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
