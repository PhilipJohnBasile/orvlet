import type { OrvletEngineMonitorView } from "@orvlet/services";

export interface EngineResourceHudState {
  readonly open: boolean;
  readonly lifetime?: number;
  readonly view?: OrvletEngineMonitorView;
  readonly error?: string;
}

const closedState: EngineResourceHudState = { open: false };
let state = closedState;
let nextLifetime = 0;
const listeners = new Set<() => void>();

function publish(next: EngineResourceHudState): void {
  if (
    state.open === next.open &&
    state.view === next.view &&
    state.error === next.error &&
    state.lifetime === next.lifetime
  )
    return;
  state = next;
  for (const listener of listeners) listener();
}

export function getEngineResourceHudState(): EngineResourceHudState {
  return state;
}

export function subscribeEngineResourceHud(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function openEngineResourceHud(view?: OrvletEngineMonitorView): void {
  publish({ open: true, lifetime: ++nextLifetime, ...(view ? { view } : {}) });
}

export function closeEngineResourceHud(): void {
  publish(closedState);
}

export function updateEngineResourceHud(view: OrvletEngineMonitorView, lifetime?: number): void {
  if (!state.open || (lifetime !== undefined && state.lifetime !== lifetime)) return;
  publish({ open: true, lifetime: state.lifetime, view });
}

export function failEngineResourceHud(error: string, lifetime?: number): void {
  if (!state.open || (lifetime !== undefined && state.lifetime !== lifetime)) return;
  publish({
    open: true,
    lifetime: state.lifetime,
    ...(state.view ? { view: state.view } : {}),
    error,
  });
}

export function retryEngineResourceHud(): void {
  if (!state.open || !state.error) return;
  publish({ open: true, lifetime: ++nextLifetime, ...(state.view ? { view: state.view } : {}) });
}
