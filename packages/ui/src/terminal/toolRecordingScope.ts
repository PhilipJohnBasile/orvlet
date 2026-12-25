/** Exact task/source identity for a window-local headless recording, never filesystem-path only. */
export function toolRecordingScope(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  sessionId?: string | null;
  logEpoch?: string;
}): string | undefined {
  if (!params.sessionId || !params.logEpoch) return undefined;
  return JSON.stringify([
    params.workspaceIdentity?.trim() || params.workspacePath,
    params.workspaceRemoteSessionId ?? "",
    params.sessionId,
    params.logEpoch,
  ]);
}
