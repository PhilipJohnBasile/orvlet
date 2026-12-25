import type { ManagedEngineId } from "@orvlet/shared/managed-engine-installs";
import type { EngineState } from "./managedEngineStatusView.js";
import type { ManagedEngineStore } from "./managedEngineStore.js";

export async function loadManagedEngineRecord(
  engine: ManagedEngineId,
  state: EngineState,
  store: ManagedEngineStore,
  name: string,
): Promise<void> {
  const read = await store.read(engine);
  if (read.kind === "ok") {
    state.record = read.record;
    state.damaged = false;
    if (read.record.removalPending) state.message = "Removal is incomplete. Retry Remove to finish; this build cannot be started.";
  } else if (read.kind === "missing") {
    delete state.record;
    state.damaged = false;
  } else {
    delete state.record;
    state.damaged = true;
    state.message = `The install record of ${name} could not be read (${read.reason}). It was left in place.`;
  }
}
