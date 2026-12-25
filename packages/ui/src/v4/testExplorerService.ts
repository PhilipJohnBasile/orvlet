// Test-explorer service projection for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only gates the
// service on remote target; no pane state is written.
export interface TestExplorerServiceInput<TService> {
  runDebugResolution: { isRemoteTarget: boolean; services: { testExplorerService?: TService | null } };
}

export function resolveTestExplorerService<TService>({ runDebugResolution }: TestExplorerServiceInput<TService>) {
  const testExplorerService = runDebugResolution.isRemoteTarget ? null : (runDebugResolution.services.testExplorerService ?? null);
  return { testExplorerService };
}
