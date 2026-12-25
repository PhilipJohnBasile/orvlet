import type { ServiceAuthorityMode } from "@orvlet/shared";

export type OrvletAgentPresentationSurface = "desktop";

interface OrvletAgentPresentationHostFacts {
  runtimeSurface?: "desktop_local_host" | "remote_workspace_host";
  serviceAuthorityMode?: ServiceAuthorityMode;
  /** Resolve the complete service port function grid for Main; retain the historical Host wording when not provided. */
  desktopContextPromptEnabled?: boolean;
}

export function resolveOrvletAgentPresentationSurface(
  facts: OrvletAgentPresentationHostFacts,
): OrvletAgentPresentationSurface | undefined {
  // Desktop capability must be presented from the Host. The existing reliable assembly facts suggest that it is not possible for each caller to repeat the independent switch.
  // Normal HTTP/manual app-server: without these two facts, keep on the terminal and avoid spreading the Desktop prompt.
  const isDesktopHost =
    facts.runtimeSurface === "desktop_local_host" ||
    facts.serviceAuthorityMode === "desktop-attached-remote";
  if (!isDesktopHost || facts.desktopContextPromptEnabled === false) {
    return undefined;
  }
  return "desktop";
}
