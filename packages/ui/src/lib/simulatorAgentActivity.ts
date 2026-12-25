// The agent-driving badge of the iOS Simulator pane (specs/ios-simulator-stream.md, row 1802).
// The window that shows a task's conversation knows which IosSimulator calls are running; the pane
// of that task reads them. Nothing is persisted.
import { create } from "zustand";
import { agentDrivesSimulator } from "@orvlet/shared/simulator-controls";

export interface RunningSimulatorCall {
  toolName: string;
  status: string;
  input?: unknown;
}

export const useSimulatorAgentActivityStore = create<{ byTask: Record<string, RunningSimulatorCall[]> }>(() => ({ byTask: {} }));

export function setSimulatorAgentActivity(taskId: string, calls: readonly RunningSimulatorCall[]): void {
  const active = calls.filter((call) => call.toolName === "IosSimulator" && call.status === "running");
  const previous = useSimulatorAgentActivityStore.getState().byTask[taskId] ?? [];
  if (active.length === 0 && previous.length === 0) return;
  useSimulatorAgentActivityStore.setState((state) => {
    const byTask = { ...state.byTask };
    if (active.length === 0) delete byTask[taskId];
    else byTask[taskId] = active;
    return { byTask };
  });
}

export function useAgentDrivesSimulator(taskId: string | null | undefined, udid: string): boolean {
  return useSimulatorAgentActivityStore((state) => Boolean(taskId) && agentDrivesSimulator(state.byTask[taskId!] ?? [], udid));
}
