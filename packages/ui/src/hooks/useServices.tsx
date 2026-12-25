/**
 * useServices — through React Context provided IServiceAccessor
 *
 * replaced props drilling, The component passed useServices() Direct access to the service.
 */
import { createContext, useContext, type ReactNode } from "react";
import type { IServiceAccessor } from "@orvlet/services";
import { withGitRepositoryTrustGate } from "@/lib/gitRepositoryTrustGate.js";

const ServiceContext = createContext<IServiceAccessor | null>(null);

export function ServiceProvider({
  services,
  children,
}: {
  services: IServiceAccessor;
  children: ReactNode;
}) {
  return <ServiceContext.Provider value={services}>{children}</ServiceContext.Provider>;
}

export function useServices(): IServiceAccessor {
  const ctx = useContext(ServiceContext);
  if (!ctx) {
    throw new Error("useServices must be in ServiceProvider Internal use");
  }
  // Git calls ask for repository trust when a Host requires it (specs/git-hardening.md).
  return withGitRepositoryTrustGate(ctx);
}

export function useOptionalServices(): IServiceAccessor | null {
  return withGitRepositoryTrustGate(useContext(ServiceContext));
}
