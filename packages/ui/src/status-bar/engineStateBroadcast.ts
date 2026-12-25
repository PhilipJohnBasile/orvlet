import type { OrvletEngineSupervisorState } from "@orvlet/shared";

type Listener = (state: OrvletEngineSupervisorState) => void;

const listeners = new Set<Listener>();

/** Broadcasts a freshly observed Engine state within the window so status-bar and Engine views stay in sync without polling. */
export function publishObservedEngineState(state: OrvletEngineSupervisorState | undefined): void {
  if (!state) return;
  for (const listener of listeners) {
    listener(state);
  }
}

export function subscribeObservedEngineState(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
