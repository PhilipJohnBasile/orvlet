import type { BrowserViewCloseTabNotification } from "@orvlet/shared";
import type { BrowserGuestExecutionContext } from "./browserGuestManager.js";

/** Builds the owner scope group required by the main→renderer close notification; the remaining fields of the full execution context are irrelevant to the renderer. */
type BrowserCloseTabNotificationOwner = Pick<
  BrowserGuestExecutionContext,
  "workspaceKey" | "sessionId" | "remoteSessionId"
>;

/**
 * The main side computes the tab owner so the renderer close notification can be routed.
 *
 * Previously the payload only had tabId, so the renderer could only find it in the side pane state of the active workspace;
 * when the user switches to another workspace the message is silently dropped, leaving persistent tabs that cannot be closed in that workspace state.
 * With the owner scope added, the renderer can go straight to the corresponding workspace's side pane and remove the tab there.
 *
 * The pure function is extracted so the field logic can be covered by a unit test: when inlined in `index.ts`, rebuilding the manager
 * would not hit the Electron entry point, and `closeTabFromRenderer` with `notifyRenderer=false` does not go through here,
 * leaving the whole Agent close-notification link field packing without any test protection.
 *
 * owner may be absent: recovery-orphan only routes the tabId internally, and the renderer falls back to "current workspace only".
 */
export function buildBrowserViewCloseTabNotification(
  tabId: string,
  owner?: BrowserCloseTabNotificationOwner,
): BrowserViewCloseTabNotification {
  if (!owner) return { tabId };
  return {
    tabId,
    workspaceKey: owner.workspaceKey,
    sessionId: owner.sessionId,
    // A remote workspace has only remoteSessionId; for a local workspace the field must be absent, not explicitly undefined,
    // Does the renderer side distinguish behavior based on whether `payload.remoteSessionId` is present?
    ...(owner.remoteSessionId ? { remoteSessionId: owner.remoteSessionId } : {}),
  };
}
