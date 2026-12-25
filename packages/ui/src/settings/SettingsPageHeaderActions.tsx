// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

const SettingsPageHeaderActionsContext = createContext<HTMLDivElement | null>(null);

export function SettingsPageHeaderActionsProvider({
  target,
  children,
}: {
  target: HTMLDivElement | null;
  children: ReactNode;
}) {
  return (
    <SettingsPageHeaderActionsContext.Provider value={target}>
      {children}
    </SettingsPageHeaderActionsContext.Provider>
  );
}

/**
 * Portals a section's header action (e.g. Refresh) onto the PageShell h1 title row.
 * Falls back to inline rendering when mounted standalone in tests.
 */
export function SettingsPageHeaderActions({ children }: { children: ReactNode }) {
  const target = useContext(SettingsPageHeaderActionsContext);
  if (!target) {
    return <div className="flex shrink-0 items-center gap-2">{children}</div>;
  }
  return createPortal(children, target);
}
