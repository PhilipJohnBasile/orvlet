interface RootStartupGateState {
  isRestoring: boolean;
  isBootstrappingInitialWorkspace: boolean;
}

interface RootStartupLoadingVisibilityState extends RootStartupGateState {
  isDesktop: boolean | undefined;
  welcomeScreenOpen: boolean;
}

interface FallbackWorkspaceCreateState {
  isMounted: boolean;
  activeWorkspacePath: string | null;
}

export function shouldBlockRootRender(state: RootStartupGateState): boolean {
  return state.isRestoring || state.isBootstrappingInitialWorkspace;
}

export function shouldShowRootStartupLoading(state: RootStartupLoadingVisibilityState): boolean {
  // The logging entrance is the result of the opening of the door block, not the back-way state that can be continued to be covered by the door block.
  return Boolean(state.isDesktop) && !state.welcomeScreenOpen && shouldBlockRootRender(state);
}

export function shouldOpenFallbackWorkspaceAfterCreate(
  state: FallbackWorkspaceCreateState,
): boolean {
  return state.isMounted && !state.activeWorkspacePath;
}
