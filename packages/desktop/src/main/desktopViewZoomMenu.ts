// View ▸ zoom items (specs/desktop-windows.md): split out of desktopApplicationMenu.ts to keep that
// module inside the max-lines rule; the accelerators follow the user's shortcut bindings.
import type { MenuItemConstructorOptions } from "electron";
import { DesktopCommandIds, desktopMenuMessageIds } from "@orvlet/shared";

export function viewZoomMenuItems(options: {
  getLabel: (id: (typeof desktopMenuMessageIds)[keyof typeof desktopMenuMessageIds]) => string;
  canZoomIn: boolean;
  canZoomOut: boolean;
  canResetZoom: boolean;
  zoomInVisibleAccelerator?: string;
  zoomInBinding?: string;
  resolveZoomAccelerator: (commandId: "zoomOut" | "resetZoom", fallback: string) => string | undefined;
  execute: (command: (typeof DesktopCommandIds)[keyof typeof DesktopCommandIds]) => void;
}): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = [
    {
      label: options.getLabel(desktopMenuMessageIds.viewZoomIn),
      accelerator: options.zoomInVisibleAccelerator,
      enabled: options.canZoomIn,
      click: () => options.execute(DesktopCommandIds.ZoomIn),
    },
  ];
  if (
    options.zoomInVisibleAccelerator !== undefined &&
    options.zoomInVisibleAccelerator !== options.zoomInBinding
  ) {
    items.push({
      label: options.getLabel(desktopMenuMessageIds.viewZoomIn),
      accelerator: options.zoomInBinding,
      visible: false,
      enabled: options.canZoomIn,
      click: () => options.execute(DesktopCommandIds.ZoomIn),
    });
  }
  items.push(
    {
      label: options.getLabel(desktopMenuMessageIds.viewZoomOut),
      accelerator: options.resolveZoomAccelerator("zoomOut", "CmdOrCtrl+-"),
      enabled: options.canZoomOut,
      click: () => options.execute(DesktopCommandIds.ZoomOut),
    },
    {
      label: options.getLabel(desktopMenuMessageIds.viewActualSize),
      accelerator: options.resolveZoomAccelerator("resetZoom", "CmdOrCtrl+0"),
      enabled: options.canResetZoom,
      click: () => options.execute(DesktopCommandIds.ResetZoom),
    },
  );
  return items;
}
