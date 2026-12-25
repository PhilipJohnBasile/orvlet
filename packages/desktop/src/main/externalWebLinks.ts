// Orvlet as an optional default web browser (specs/default-web-browser.md, ledger row 3189): a link from another app or an
// HTML file from Finder arrives as an `open-url` / `open-file` event. Main validates it, brings a window forward and hands
// the page to the renderer, which opens it as a tab in the active task's browser panel or starts a new task with the page open.
// Electron-free: the window operations are injected.
import { pathToFileURL } from "node:url";

export const EXTERNAL_WEB_URL_MAX_CHARS = 2048;
export type ExternalWebLinkMode = "tab" | "task";

export type ExternalWebTarget = { ok: true; url: string; kind: "web" | "file" } | { ok: false; reason: string };

// eslint-disable-next-line no-control-regex -- A URL from another app must not carry control characters.
const CONTROL = /[\x00-\x1f\x7f]/u;

/** `http`/`https` pages without embedded credentials, or an absolute `.html`/`.htm`/`.xhtml` file path. */
export function parseExternalWebTarget(raw: string): ExternalWebTarget {
  const text = raw.trim();
  if (!text || text.length > EXTERNAL_WEB_URL_MAX_CHARS || CONTROL.test(text)) return { ok: false, reason: "That link is not valid." };
  if (text.startsWith("/")) {
    return /\.(?:x?html?)$/iu.test(text) ? { ok: true, url: pathToFileURL(text).href, kind: "file" } : { ok: false, reason: "Only HTML files open in the browser." };
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, reason: "That link is not valid." };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: "Only http and https links open in the browser." };
  if (url.username || url.password) return { ok: false, reason: "Links with a user name or password are not opened." };
  if (!url.hostname) return { ok: false, reason: "That link has no host." };
  return { ok: true, url: url.href, kind: "web" };
}

export function isHttpUrlText(raw: string): boolean {
  return /^https?:\/\//iu.test(raw.trim());
}

export interface ExternalWebLinkDeps<Window> {
  mode(): Promise<ExternalWebLinkMode>;
  /** The window to use: the focused main window, else the first one; null when none is open. */
  resolveWindow(): Window | null;
  /** Opens the first window when none exists. */
  ensureWindow(): Promise<void>;
  /** Resolves when the window's renderer can take the request. */
  rendererReady(window: Window): Promise<boolean>;
  activate(window: Window): void;
  openInBrowserPanel(window: Window, url: string): void;
  startTaskWithPage(window: Window, url: string): void;
  log(message: string): void;
}

/** Returns whether the page was handed to a window. */
export async function routeExternalWebTarget<Window>(deps: ExternalWebLinkDeps<Window>, target: ExternalWebTarget): Promise<boolean> {
  if (!target.ok) {
    deps.log(`[external-link] refused: ${target.reason}`);
    return false;
  }
  let window = deps.resolveWindow();
  if (!window) {
    await deps.ensureWindow();
    window = deps.resolveWindow();
  }
  if (!window || !(await deps.rendererReady(window))) {
    deps.log("[external-link] no window could take the page");
    return false;
  }
  deps.activate(window);
  if ((await deps.mode()) === "task") deps.startTaskWithPage(window, target.url);
  else deps.openInBrowserPanel(window, target.url);
  deps.log(`[external-link] opened a ${target.kind} page as ${(await deps.mode()) === "task" ? "a new task" : "a tab"}`);
  return true;
}
