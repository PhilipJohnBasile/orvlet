import type { BrowserCommand } from "@orvlet/shared";
import { executeBrowserCommandOnView } from "../browserView/browserCommandExecutor.js";
import type { BrowserAccountActionContext } from "../browserView/browserAccountActionGate.js";
import { readBrowserPageLogs } from "../browserView/browserPageLogs.js";
import type { CdpConnection } from "./cdpConnection.js";
import type { UserChromeTab } from "./userChromeTab.js";
import { unsupported, type PartialResult } from "./userChromeSupport.js";

/** Uses Main's existing owner and scoped tab; retains no connection or task membership. */
export async function executeUserChromeTabCommand(
  owner: { connection: CdpConnection | null; removeTab: (tab: UserChromeTab) => void },
  scope: { activeTabId?: string },
  tab: UserChromeTab,
  command: BrowserCommand,
  signal?: AbortSignal,
  accountAction?: BrowserAccountActionContext,
): Promise<PartialResult> {
  switch (command.method) {
    case "activateTab":
      await owner.connection?.send("Target.activateTarget", { targetId: tab.targetId });
      scope.activeTabId = tab.tabId;
      await tab.refreshState();
      return { ok: true, tab: tab.summary(true) };
    case "close":
      await owner.connection?.send("Target.closeTarget", { targetId: tab.targetId });
      owner.removeTab(tab);
      return { ok: true };
    case "getDialog":
      return { ok: true, dialog: tab.dialog };
    case "handleDialog":
      await tab.send("Page.handleJavaScriptDialog", {
        accept: command.accept,
        ...(command.promptText !== undefined ? { promptText: command.promptText } : {}),
      });
      tab.dialog = null;
      return { ok: true };
    case "consoleMessages":
    case "networkRequests":
    case "responseBody":
      return readBrowserPageLogs(tab.logs, command);
    case "playwright": {
      const name = command.action.name;
      if (name === "waitForEvent" || name === "downloadPath" || name === "fileChooserSetFiles") {
        return unsupported(`playwright.${name}`);
      }
      break;
    }
    default:
      break;
  }
  await tab.refreshState();
  const { elapsedMs: _elapsedMs, ...result } = await executeBrowserCommandOnView(
    tab.toControlledView(),
    command,
    // Account steps stay with the user (specs/browser-account-actions-v153-row-1374.md).
    { signal, ...(accountAction ? { accountAction } : {}) },
  );
  await tab.refreshState().catch(() => undefined);
  return result;
}
