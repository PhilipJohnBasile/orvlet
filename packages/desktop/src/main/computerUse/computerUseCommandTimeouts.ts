import {
  COMPUTER_USE_BATCH_MAX_TIMEOUT_MS,
  estimateComputerUseBatchTimeoutMs,
  type ComputerUseCommand,
} from "@orvlet/shared";
import { ComputerUseHelperError } from "./computerUseHelperClient.js";

export { COMPUTER_USE_BATCH_MAX_TIMEOUT_MS };

/** How long Main waits for the helper to answer one command (specs/computer-use.md). */
export function timeoutFor(command: ComputerUseCommand): number {
  switch (command.method) {
    case "typeText":
      return 15_000 + command.text.length * 30;
    case "getAppState":
    case "findElements":
      return 25_000;
    // One window capture (10 s budget) plus on-device text recognition, which may load Vision cold.
    case "findText":
      return 60_000;
    // An accessibility write and a read back; the helper also observes the state around it.
    case "selectOption":
    case "setValue":
    case "performAction":
      return 15_000;
    case "openApp":
      return 20_000;
    case "batch": {
      const total = estimateComputerUseBatchTimeoutMs(command.actions);
      if (total > COMPUTER_USE_BATCH_MAX_TIMEOUT_MS) {
        throw new ComputerUseHelperError(
          "invalid_request",
          `This batch needs about ${Math.ceil(total / 1_000)} seconds, which exceeds the ${COMPUTER_USE_BATCH_MAX_TIMEOUT_MS / 1_000}-second limit. Shorten the batch; no actions were sent.`,
        );
      }
      return total;
    }
    default:
      return 15_000;
  }
}

/** Commands that act on the whole Mac rather than one app: no app resolution or app policy. */
export const NON_APP_METHODS = new Set(["listDisplays", "readClipboard", "writeClipboard"]);
