import {
  APPSHOT_MAX_ELEMENTS,
  extractComputerUseScreenshot,
  formatAppshotAppText,
  isAppshotPrivacyIndicatorWindow,
  sanitizeAppshotElements,
  type AppshotFailureCode,
} from "@orvlet/shared";
import { ComputerUseHelperError, type ComputerUseHelperClient } from "./computerUseHelperClient.js";

/**
 * Appshots (specs/appshots.md): one screenshot of the frontmost window of another app, taken with
 * the screenshot-only helper (the live preview's), so it never waits for or disturbs an agent
 * action. It only preflights Screen Recording and never prompts.
 */

export type AppshotCaptureResult =
  | {
      ok: true;
      app: string;
      bundleId?: string;
      windowTitle?: string;
      mimeType: "image/jpeg" | "image/png";
      data: string;
      width: number;
      height: number;
      /** Set with Settings → Appshots → Include app text on (specs/appshots.md, row 3151). */
      appText?: string;
    }
  | { ok: false; code: AppshotFailureCode; app?: string };

export const APPSHOT_MAX_IMAGE_EDGE = 2048;
/** The helper walk stays small; the text itself is capped by formatAppshotAppText. */
const APPSHOT_MAX_TREE_ELEMENTS = 2_000;
/**
 * Above the helper's own 10-second capture budget: the capture runs in the shared capture helper
 * (specs/computer-use.md, "One capture process"), which a slow capture must not end.
 */
const APPSHOT_TIMEOUT_MS = 12_000;

interface FrontApp {
  name?: string;
  bundleId?: string;
  pid?: number;
}

/**
 * The front window's accessibility text (specs/appshots.md, "Include app text"). Accessibility is
 * touched only from here: with the permission missing this asks the helper to prompt — the one
 * place Appshots may — and the capture continues without text. No failure here costs the image.
 */
async function readFrontWindowAppText(
  shooter: ComputerUseHelperClient,
  pid: number,
  logger: { warn(message: string): void },
): Promise<string | undefined> {
  try {
    const permissions = (await shooter.request("permissions", {}, { timeoutMs: 5_000 })) as {
      accessibility?: unknown;
    };
    if (permissions.accessibility !== true) {
      // Asked only now (row 3151); the grant lands for a later capture.
      await shooter.request("requestPermission", { kind: "accessibility" }, { timeoutMs: 10_000 });
      logger.warn("[appshots] Accessibility is not granted; the window text was skipped for this capture");
      return undefined;
    }
    const state = (await shooter.request(
      "getAppState",
      { app: `pid:${pid}`, screenshot: false, maxElements: APPSHOT_MAX_TREE_ELEMENTS },
      { timeoutMs: 8_000 },
    )) as { elements?: unknown };
    const elements = Array.isArray(state.elements)
      ? sanitizeAppshotElements(state.elements, APPSHOT_MAX_ELEMENTS)
      : [];
    const text = formatAppshotAppText(elements);
    return text || undefined;
  } catch (error) {
    // Never cost the image: the text is a bonus on the capture the user asked for.
    logger.warn(`[appshots] reading the window text failed: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export async function captureFrontmostWindowWith(
  shooter: ComputerUseHelperClient,
  policy: {
    /** Orvlet's own processes and bundle ids. */
    isOrvlet(app: FrontApp): boolean;
    /** Apps Computer Use never touches (password managers, Keychain Access, …). */
    isForbidden(app: { name: string; bundleId?: string; pid: number }): boolean;
    logger: { warn(message: string): void };
  },
  options?: { includeAppText?: boolean },
): Promise<AppshotCaptureResult> {
  try {
    // Preflight only (CGPreflightScreenCaptureAccess): never shows the system prompt.
    const permissions = (await shooter.request("permissions", {}, { timeoutMs: 5_000 })) as { screenRecording?: unknown };
    if (permissions.screenRecording !== true) return { ok: false, code: "screen_recording_permission_missing" };
    const front = (await shooter.request("frontmostWindow", {}, { timeoutMs: 5_000 })) as {
      app?: FrontApp;
      window?: { windowId?: number; title?: string };
    };
    const app = front.app ?? {};
    const name = app.name ?? "The app";
    if (policy.isOrvlet(app)) return { ok: false, code: "orvlet_frontmost" };
    if (app.pid === undefined || policy.isForbidden({ name, ...(app.bundleId ? { bundleId: app.bundleId } : {}), pid: app.pid })) {
      return { ok: false, code: "app_forbidden", app: name };
    }
    if (front.window?.windowId === undefined) return { ok: false, code: "no_window", app: name };
    if (
      isAppshotPrivacyIndicatorWindow({
        title: front.window.title,
        ownerName: app.name,
        ownerBundleId: app.bundleId,
      })
    ) {
      return { ok: false, code: "no_window", app: name };
    }
    const result = await shooter.request(
      "screenshot",
      { app: `pid:${app.pid}`, windowId: front.window.windowId, maxImageEdge: APPSHOT_MAX_IMAGE_EDGE, observeOnly: true },
      { timeoutMs: APPSHOT_TIMEOUT_MS },
    );
    const image = extractComputerUseScreenshot(result);
    if (!image) return { ok: false, code: "screenshot_failed", app: name };
    const windowTitle = image.windowTitle ?? front.window.title;
    if (
      isAppshotPrivacyIndicatorWindow({
        title: windowTitle,
        ownerName: app.name,
        ownerBundleId: app.bundleId,
      })
    ) {
      return { ok: false, code: "no_window", app: name };
    }
    // Row 3151 (specs/appshots.md, "Include app text"): the text is read after the image so no
    // failure or delay here can cost the capture the user asked for.
    const appText = options?.includeAppText
      ? await readFrontWindowAppText(shooter, app.pid, policy.logger)
      : undefined;
    return {
      ok: true,
      app: name,
      ...(app.bundleId ? { bundleId: app.bundleId } : {}),
      ...(windowTitle ? { windowTitle } : {}),
      mimeType: image.mimeType,
      data: image.data,
      width: image.width,
      height: image.height,
      ...(appText ? { appText } : {}),
    };
  } catch (error) {
    if (error instanceof ComputerUseHelperError) {
      if (error.code === "screen_recording_permission_missing") return { ok: false, code: error.code };
      if (error.code === "no_window") return { ok: false, code: "no_window" };
      if (error.code === "helper_unavailable") return { ok: false, code: "helper_unavailable" };
    }
    policy.logger.warn(`[appshots] capture failed: ${error instanceof Error ? error.message : String(error)}`);
    return { ok: false, code: "screenshot_failed" };
  }
}
