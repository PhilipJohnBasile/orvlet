/** Main-owned, in-memory camera permission leases for active voice conversations. */
const cameraSessionByWebContents = new Map<number, string>();

export function grantVoiceCameraLease(webContentsId: number, sessionId: string): void {
  if (!Number.isInteger(webContentsId) || webContentsId < 1 || !sessionId) return;
  cameraSessionByWebContents.set(webContentsId, sessionId);
}

export function hasVoiceCameraLease(webContentsId: number, sessionId?: string): boolean {
  const activeSessionId = cameraSessionByWebContents.get(webContentsId);
  return (
    activeSessionId !== undefined && (sessionId === undefined || sessionId === activeSessionId)
  );
}

/** A stale stop cannot revoke a later camera session owned by the same window. */
export function revokeVoiceCameraLease(webContentsId: number, sessionId?: string): void {
  const activeSessionId = cameraSessionByWebContents.get(webContentsId);
  if (activeSessionId === undefined || (sessionId !== undefined && sessionId !== activeSessionId))
    return;
  cameraSessionByWebContents.delete(webContentsId);
}
