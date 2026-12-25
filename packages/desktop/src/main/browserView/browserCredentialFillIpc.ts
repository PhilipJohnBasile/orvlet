/**
 * The dedicated renderer ↔ Main routes of the browser credential fill
 * (specs/browser-credential-fill-v153-row1376.md). The submit route is the only path a credential
 * takes; it goes from the owner window straight to Main and is never logged or forwarded.
 */
import { BrowserWindow, type IpcMain } from "electron";
import {
  PlatformChannels,
  browserCredentialAccessResumeRequestSchema,
  browserCredentialFillFromSavedRequestSchema,
  browserCredentialFillSubmitRequestSchema,
  browserCredentialSavedAccountsRequestSchema,
  browserPasswordGrantRevokeRequestSchema,
  browserPasswordManagerSetRequestSchema,
  type BrowserPasswordsState,
} from "@orvlet/shared";
import type { BrowserGuestManager } from "./browserGuestManager.js";
import type { PasswordManagerRegistry } from "./browserPasswordManagers.js";
import { createSavedPasswordFill, type BrowserPasswordGrants, type SavedPasswordSource } from "./browserSavedPasswords.js";

export function registerBrowserCredentialFillIpc(ipcMain: IpcMain, manager: BrowserGuestManager): void {
  manager.setCredentialFillPresenter({
    showRequest: (windowId, prompt) => {
      const win = BrowserWindow.fromId(windowId);
      if (!win || win.isDestroyed()) return false;
      win.webContents.send(PlatformChannels.BrowserCredentialFillPrompt, prompt);
      return true;
    },
    closeRequest: (windowId, requestId) => {
      const win = BrowserWindow.fromId(windowId);
      if (!win || win.isDestroyed()) return;
      win.webContents.send(PlatformChannels.BrowserCredentialFillPrompt, {
        requestId,
        tabId: "",
        origin: "",
        fieldLabel: "",
        expiresAt: 0,
        closed: true,
      });
    },
    showGuard: (windowId, state) => {
      const win = BrowserWindow.fromId(windowId);
      if (!win || win.isDestroyed()) return;
      win.webContents.send(PlatformChannels.BrowserCredentialGuard, state);
    },
  });

  ipcMain.handle(PlatformChannels.BrowserCredentialFillSubmit, async (event, payload: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    // Parse without echoing the payload anywhere: it may hold the credential.
    const parsed = browserCredentialFillSubmitRequestSchema.safeParse(payload);
    if (!win || win.isDestroyed() || !parsed.success) return { filled: false };
    return await manager.submitCredentialFillFromRenderer({ windowId: win.id, ...parsed.data });
  });

  ipcMain.handle(PlatformChannels.BrowserCredentialAccessResume, async (event, payload: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const parsed = browserCredentialAccessResumeRequestSchema.safeParse(payload);
    if (!win || win.isDestroyed() || !parsed.success) return { resumed: false };
    return await manager.resumeBrowserAccessFromRenderer({ windowId: win.id, ...parsed.data });
  });
}

/**
 * Saved passwords (specs/browser-credential-fill-v153-row1376.md, "Saved passwords"): the renderer
 * gets account names only; Main reads the password and fills through the same submit checks.
 */
export function registerBrowserSavedPasswordsIpc(
  ipcMain: IpcMain,
  manager: BrowserGuestManager,
  saved: {
    source: SavedPasswordSource | null | Promise<SavedPasswordSource | null>;
    grants: BrowserPasswordGrants;
    managers?: PasswordManagerRegistry;
  },
): void {
  const savedFillPromise = Promise.resolve(saved.source).then((source) =>
    createSavedPasswordFill({
      // The enabled password managers join the keychain source (specs/browser-password-manager-signin.md, row 2596).
      source: saved.managers ? saved.managers.compose(source) : source,
      grants: saved.grants,
      pendingOrigin: (windowId, requestId) => manager.credentialFillPendingOrigin(windowId, requestId),
      submit: (windowId, payload) => manager.submitCredentialFillFromRenderer({ windowId, ...payload }),
    }),
  );
  ipcMain.handle(PlatformChannels.BrowserCredentialSavedAccounts, async (event, payload: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const parsed = browserCredentialSavedAccountsRequestSchema.safeParse(payload);
    if (!win || win.isDestroyed() || !parsed.success) return { available: false, accounts: [] };
    return await (await savedFillPromise).accountsFor(win.id, parsed.data.requestId);
  });
  ipcMain.handle(PlatformChannels.BrowserCredentialFillFromSaved, async (event, payload: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const parsed = browserCredentialFillFromSavedRequestSchema.safeParse(payload);
    if (!win || win.isDestroyed() || !parsed.success) return { filled: false };
    return await (await savedFillPromise).fillFromSaved(win.id, parsed.data);
  });
  const passwordsState = async (): Promise<BrowserPasswordsState> => {
    const savedFill = await savedFillPromise;
    return {
      source: savedFill.sourceInfo(),
      grants: await saved.grants.list(),
      ...(saved.managers ? { managers: await saved.managers.states() } : {}),
    };
  };
  ipcMain.handle(PlatformChannels.BrowserPasswordsSetManager, async (_event, payload: unknown) => {
    const parsed = browserPasswordManagerSetRequestSchema.safeParse(payload);
    if (parsed.success && saved.managers) await saved.managers.setEnabled(parsed.data.id, parsed.data.enabled);
    return await passwordsState();
  });
  ipcMain.handle(PlatformChannels.BrowserPasswordsState, () => passwordsState());
  ipcMain.handle(PlatformChannels.BrowserPasswordsRevoke, async (_event, payload: unknown) => {
    const parsed = browserPasswordGrantRevokeRequestSchema.safeParse(payload);
    if (parsed.success) await saved.grants.revoke(parsed.data.origin, parsed.data.account);
    return await passwordsState();
  });
}
