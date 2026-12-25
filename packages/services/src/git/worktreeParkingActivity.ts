import { isAbsolute, relative } from "node:path";
// Spec: specs/worktrees.md. Reads existing Host authorities; never starts a runtime or stops work.
import type { EnvironmentRunSnapshot, GitRepositoryRequest } from "@orvlet/shared";

export interface WorktreeParkingActivityReader {
  (target: GitRepositoryRequest & { workspaceIdentity?: string }): Promise<{ busy: boolean; reason?: string }>;
}
export function createWorktreeParkingActivityReader(ports: {
  hasLiveRuntime(target: GitRepositoryRequest & { workspaceIdentity?: string }): Promise<boolean>;
  listEnvironmentRuns(): Promise<EnvironmentRunSnapshot[]>;
  listTerminals(): Array<{ workspaceKey: string; cwd: string }>;
  backgroundTerminals(): Promise<{ supported: boolean; running: number; otherVersion?: boolean }>;
}): WorktreeParkingActivityReader {
  return async (target) => {
    const identity = target.workspaceIdentity?.trim() || target.workspacePath;
    // Errors deliberately propagate to admission. Missing runtime knowledge is not an idle assertion.
    // Task lists omit temporary/deferred sessions and background work. Any live runtime is busy
    // until a complete runtime activity contract is available, even when listed tasks appear idle.
    if (await ports.hasLiveRuntime(target)) return { busy: true, reason: "This checkout still has a live agent runtime. Close its project before saving or recovering a copy." };
    const localInside = (path: string) => { const part = relative(target.workspacePath, path); return identity === target.workspacePath && (part === "" || (part !== ".." && !part.startsWith("../") && !isAbsolute(part))); };
    const runs = await ports.listEnvironmentRuns();
    if (runs.some((run) => (run.workspaceKey === identity || (localInside(run.cwd))) && run.status === "running")) return { busy: true, reason: "The checkout has a running environment job." };
    if (ports.listTerminals().some((terminal) => (terminal.workspaceKey === identity || localInside(terminal.cwd)))) return { busy: true, reason: "Close the checkout's terminals before saving or recovering a copy." };
    const background = await ports.backgroundTerminals();
    if (background.otherVersion || background.running > 0) return { busy: true, reason: "This Host has background terminals or incompatible terminal-host activity. Close them before saving or recovery." };
    return { busy: false };
  };
}
