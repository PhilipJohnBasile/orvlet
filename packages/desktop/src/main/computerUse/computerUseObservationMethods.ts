import type { ComputerUseStatus } from "@orvlet/shared";
import { ComputerUseHelperError, type ComputerUseHelperClient } from "./computerUseHelperClient.js";
import { captureFrontmostWindowWith } from "./computerUseAppshotCapture.js";
import type { ComputerUseController, ComputerUseControllerOptions } from "./computerUseControllerTypes.js";

type WithShooter = <T>(use: (shooter: ComputerUseHelperClient) => Promise<T>) => Promise<T>;

/**
 * Input observations use the observation helper's Main-owned lifecycle; the Appshot window capture
 * runs in the capture helper, the only process that uses ScreenCaptureKit (specs/computer-use.md).
 */
export function createComputerUseObservationMethods(
  options: Pick<ComputerUseControllerOptions, "hostBundleIds" | "hostProcessIds" | "logger">,
  unsupportedReason: () => ComputerUseStatus["unsupportedReason"],
  withShooter: WithShooter,
  hasShooter: () => boolean,
  withCaptureHelper: WithShooter,
  isForbidden: (app: { name: string; bundleId?: string; pid: number; running: boolean }) => boolean,
): Pick<
  ComputerUseController,
  | "captureFrontmostWindow"
  | "startDemonstrationInputCapture"
  | "drainDemonstrationInputCapture"
  | "stopDemonstrationInputCapture"
  | "discardDemonstrationInputCapture"
> {
  const requireSupported = (): void => {
    const reason = unsupportedReason();
    if (reason) throw new ComputerUseHelperError("helper_unavailable", "Manual action capture is not available on this Mac.");
  };

  return {
    async captureFrontmostWindow(captureOptions) {
      const reason = unsupportedReason();
      if (reason) return { ok: false, code: reason === "helper-missing" ? "helper_unavailable" : "not_supported" };
      return withCaptureHelper((shooter) =>
        captureFrontmostWindowWith(
          shooter,
          {
            isOrvlet: (app) =>
              (app.pid !== undefined && options.hostProcessIds.includes(app.pid)) ||
              (app.bundleId !== undefined && options.hostBundleIds.some((id) => id.toLowerCase() === app.bundleId!.toLowerCase())),
            isForbidden: (app) => isForbidden({ ...app, running: true }),
            logger: options.logger,
          },
          captureOptions?.includeAppText ? { includeAppText: true } : undefined,
        ),
      );
    },

    async startDemonstrationInputCapture() {
      requireSupported();
      const result = await withShooter((shooter) =>
        shooter.request(
          "startDemonstrationInputCapture",
          { hostBundleIds: options.hostBundleIds, hostProcessIds: options.hostProcessIds },
          { timeoutMs: 5_000 },
        ),
      );
      if (!result || typeof result !== "object" || (result as { started?: unknown }).started !== true) {
        throw new ComputerUseHelperError("invalid_response", "The Computer Use helper did not start manual action capture.");
      }
    },

    async drainDemonstrationInputCapture() {
      requireSupported();
      return withShooter((shooter) => shooter.request("drainDemonstrationInputCapture", {}, { timeoutMs: 5_000 }));
    },

    async stopDemonstrationInputCapture() {
      if (!hasShooter()) return { events: [], dropped: 0 };
      return withShooter((shooter) => shooter.request("stopDemonstrationInputCapture", {}, { timeoutMs: 5_000 }));
    },

    async discardDemonstrationInputCapture() {
      if (!hasShooter()) return;
      const result = await withShooter((shooter) => shooter.request("discardDemonstrationInputCapture", {}, { timeoutMs: 5_000 }));
      if (!result || typeof result !== "object" || (result as { discarded?: unknown }).discarded !== true) {
        throw new ComputerUseHelperError("invalid_response", "The Computer Use helper did not discard manual action capture.");
      }
    },
  };
}
