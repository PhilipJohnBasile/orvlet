/** Host-owned admission; workspace identity is never inferred from a remote path. */
export interface WorktreeParkingUseTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  resource?: "git";
}
export interface WorktreeParkingUsePermit { release(): void }
export interface WorktreeParkingUseAdmission {
  acquireUse(target: WorktreeParkingUseTarget): Promise<WorktreeParkingUsePermit>;
}
