import { app } from "electron";
import { applyEarlyChromiumHardwareAccelerationBootstrap } from "./desktopChromiumHardwareAccelerationBootstrap.js";

export const hardwareAccelerationEnabledAtStartup =
  applyEarlyChromiumHardwareAccelerationBootstrap(app);
