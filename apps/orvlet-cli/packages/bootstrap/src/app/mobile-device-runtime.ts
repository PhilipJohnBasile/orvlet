// Device tools for the app sessions of this process (specs/device-tools.md "Ownership").

import { getProcessMobileDeviceManager } from "@orvlet/adapters/mobile-device";
import type { Logger, MobileDevicePort } from "@orvlet/contracts";

let logged = false;

/**
 * The process-wide device manager, or undefined when neither simctl nor adb is installed (then the
 * IosSimulator and AndroidEmulator tools are not offered). Detection only checks files.
 */
export async function createAppMobileDevicePort(options: {
  env: NodeJS.ProcessEnv;
  logger?: Logger;
}): Promise<MobileDevicePort | undefined> {
  try {
    const manager = await getProcessMobileDeviceManager({ env: options.env });
    if (manager && !logged) {
      logged = true;
      options.logger?.info("Device tools available", {
        event: "mobile_device.tools.detected",
        module: "bootstrap.mobile_device",
        ios: Boolean(manager.tools.simctl),
        iosInput: manager.tools.iosInput?.kind ?? "none",
        android: Boolean(manager.tools.adb),
        androidBoot: Boolean(manager.tools.emulator),
      });
    }
    return manager;
  } catch (error) {
    options.logger?.warn("Device tool detection failed", {
      event: "mobile_device.tools.detect_failed",
      module: "bootstrap.mobile_device",
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}
