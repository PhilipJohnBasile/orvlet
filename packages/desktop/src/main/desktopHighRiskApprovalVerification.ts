// Main verifies the owner. The caller still owns admission of the original approval or pairing action.
import { BrowserWindow, dialog, ipcMain, systemPreferences } from "electron";
import type { IpcMainInvokeEvent } from "electron";
import { PlatformChannels, type HighRiskApprovalVerificationResult } from "@orvlet/shared";
import { verifyHighRiskApproval, normalizeVerificationReason, type createMacOwnerVerification } from "./highRiskApprovalVerificationPolicy.js";

async function confirmWithDialog(
  window: BrowserWindow,
  reason: string,
): Promise<boolean | null> {
  const options = {
    type: "warning" as const,
    buttons: ["Approve", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    message: `Orvlet wants to ${reason}.`,
    detail: "Touch ID is not available. Confirm that you want to continue.",
  };
  if (window.isDestroyed()) return null;
  const result = await dialog.showMessageBox(window, options);
  return result.response === 0;
}

type VerificationLogger = { info: (...args: unknown[]) => void };

export function registerHighRiskApprovalVerificationIpc(
  logger: VerificationLogger,
  macOwner: Pick<ReturnType<typeof createMacOwnerVerification>, "verify">,
  mayPrompt: () => boolean,
): void {
  ipcMain.handle(
    PlatformChannels.ConfirmHighRiskApproval,
    async (event: IpcMainInvokeEvent, request: unknown): Promise<HighRiskApprovalVerificationResult> => {
      const window = BrowserWindow.fromWebContents(event.sender);
      if (!window || window.isDestroyed() || !mayPrompt()) return { approved: false, method: "unavailable" };
      const rawReason = typeof request === "object" && request !== null
        ? (request as { reason?: unknown }).reason
        : undefined;
      const reason = normalizeVerificationReason(rawReason);
      const confirm = () => confirmWithDialog(window, reason);
      const outcome = process.platform === "darwin"
        ? await macOwner.verify(reason, confirm)
        : await verifyHighRiskApproval(reason, {
            platform: process.platform,
            canPromptTouchID: () => systemPreferences.canPromptTouchID(),
            promptTouchID: (message) => systemPreferences.promptTouchID(message),
            confirm,
          });
      if (window.isDestroyed() || event.senderFrame === null || !mayPrompt()) {
        return { approved: false, method: outcome.method };
      }
      logger.info("[approval-verification] finished", outcome);
      return outcome;
    },
  );
}
