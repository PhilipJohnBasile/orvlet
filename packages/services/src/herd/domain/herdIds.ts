// herdr-style pane ids for Orvlet terminals (specs/herd.md, "Socket API"): `w<n>` per workspace in
// the order the Host first sees it, `w<n>:p<terminal id>` per pane. Kept for the Host's lifetime so
// a pane's id does not change while the socket API is turned off and on.

export interface HerdIdMap {
  workspaceId(workspaceKey: string): string;
  paneId(workspaceKey: string, terminalId: string): string;
  /** The terminal id of a pane id, or null when it is not one. */
  terminalId(paneId: unknown): string | null;
}

export function createHerdIdMap(): HerdIdMap {
  const workspaces = new Map<string, string>();
  const workspaceId = (workspaceKey: string) => {
    let id = workspaces.get(workspaceKey);
    if (!id) {
      id = `w${workspaces.size + 1}`;
      workspaces.set(workspaceKey, id);
    }
    return id;
  };
  return {
    workspaceId,
    paneId: (workspaceKey, terminalId) => `${workspaceId(workspaceKey)}:p${terminalId}`,
    terminalId: (paneId) => {
      const match = typeof paneId === "string" ? /^(w\d+):p(\d{1,9})$/u.exec(paneId) : null;
      // The workspace part must be the one this map gave out, so `w9:p1` never reaches `w1:p1`.
      return match && [...workspaces.values()].includes(match[1]!) ? match[2]! : null;
    },
  };
}
