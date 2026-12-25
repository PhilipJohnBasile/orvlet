// Web preferences Main applies to every embedded browser guest (specs/browser-use.md). Pure.

/** The subset of Electron web preferences this policy sets. */
export interface EmbeddedBrowserGuestWebPreferences {
  preload?: string;
  contextIsolation?: boolean;
  nodeIntegration?: boolean;
  nodeIntegrationInSubFrames?: boolean;
  sandbox?: boolean;
  webSecurity?: boolean;
  allowRunningInsecureContent?: boolean;
  nodeIntegrationInWorker?: boolean;
  webviewTag?: boolean;
  transparent?: boolean;
}

export function applyEmbeddedBrowserGuestWebPreferences(
  webPreferences: EmbeddedBrowserGuestWebPreferences,
  dialogPreloadPath: string,
): void {
  // CDP in origin Dialog Replaced after created UI, macOS may still show the in-line Chromium
  // NSAlert. The fixed preload in each frame calls the original API in an isolated world and exposes
  // an alert/confirm synchronous bridge; the page world gets no Node or arbitrary IPC ability.
  webPreferences.preload = dialogPreloadPath;
  webPreferences.contextIsolation = true;
  webPreferences.nodeIntegration = false;
  webPreferences.nodeIntegrationInSubFrames = true;
  webPreferences.sandbox = true;
  webPreferences.webSecurity = true;
  webPreferences.allowRunningInsecureContent = false;
  webPreferences.nodeIntegrationInWorker = false;
  // A site in the embedded browser cannot host its own <webview>.
  webPreferences.webviewTag = false;
  // A guest is transparent by default, so a page without a background of its own showed the host
  // behind it: in dark mode a JSON or plain-text page drew its dark-scheme white text on the host's
  // white. An opaque guest paints its own canvas for its color scheme, as a normal browser does;
  // nothing is injected into the page.
  webPreferences.transparent = false;
}
