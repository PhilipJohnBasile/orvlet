import * as React from "react";

/**
 * The element overlay primitives portal into. Undefined keeps Radix's default target (the source
 * document body). A popped-out side pane provides its child document body so its menus, selects,
 * tooltips and dialogs open in the window the user is working in
 * (specs/side-pane-popout-v153-row-1390.md, "Overlays opened inside a pop-out").
 */
const OverlayPortalContainerContext = React.createContext<HTMLElement | undefined>(undefined);

function OverlayPortalContainerProvider({
  container,
  children,
}: {
  container: HTMLElement | undefined;
  children: React.ReactNode;
}) {
  return (
    <OverlayPortalContainerContext.Provider value={container}>
      {children}
    </OverlayPortalContainerContext.Provider>
  );
}

function useOverlayPortalContainer(): HTMLElement | undefined {
  return React.useContext(OverlayPortalContainerContext);
}

export { OverlayPortalContainerProvider, useOverlayPortalContainer };
