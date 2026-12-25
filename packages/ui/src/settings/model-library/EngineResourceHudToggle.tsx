import { useSyncExternalStore } from "react";
import type { OrvletEngineMonitorView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import {
  closeEngineResourceHud,
  getEngineResourceHudState,
  openEngineResourceHud,
  subscribeEngineResourceHud,
} from "./engineResourceHudState.js";

export function EngineResourceHudToggle({ view }: { view?: OrvletEngineMonitorView }) {
  const state = useSyncExternalStore(
    subscribeEngineResourceHud,
    getEngineResourceHudState,
    getEngineResourceHudState,
  );

  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      aria-pressed={state.open}
      onClick={() => (state.open ? closeEngineResourceHud() : openEngineResourceHud(view))}
      data-testid="engine-resource-hud-toggle"
    >
      {state.open ? "Hide floating HUD" : "Show floating HUD"}
    </Button>
  );
}
