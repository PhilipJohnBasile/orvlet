import { ComputerUseHelperError, type ComputerUseHelperClient } from "./computerUseHelperClient.js";

/**
 * Types dictated text into the app in front (specs/global-transcription-hotkey.md, "Delivery") with
 * the Computer Use helper's own methods. Accessibility is only preflighted, never requested; Orvlet
 * itself and the apps Computer Use never touches are not typed into; and text goes only into the app
 * that was in front when the dictation started, and only into a focused, non-secure text field.
 */

export const FRONTMOST_TYPING_MAX_CHARS = 10_000;
const TYPING_TIMEOUT_MS = 60_000;

interface FrontApp {
  name?: string;
  bundleId?: string;
  pid?: number;
}

/** The app in front when a dictation started: the only app its text may be typed into. */
export interface FrontmostTarget {
  pid: number;
  name: string;
  /** Also read for the activity timeline (row 1829); dictation compares only the process. */
  bundleId?: string;
  windowTitle?: string;
}

export type FrontmostTypingResult =
  | { ok: true; app: string }
  | {
      ok: false;
      code:
        | "accessibility_missing"
        | "accessibility_revoked"
        | "orvlet_frontmost"
        | "app_forbidden"
        | "app_changed"
        | "no_app"
        | "no_text_field"
        | "secure_field"
        | "too_long"
        | "typing_unverified"
        | "typing_failed";
      app?: string;
    };

interface FrontmostPolicy {
  isOrvlet(app: FrontApp): boolean;
  isForbidden(app: { name: string; bundleId?: string; pid: number }): boolean;
  logger: { warn(message: string): void };
}

/** Line breaks become spaces: dictation never presses Return in the app in front. */
export function dictationTypingText(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/gu, " ").trim();
}

/**
 * The app in front right now, for a dictation that is starting. Reading it needs no permission
 * (`frontmostWindow` uses only the window list); null when it cannot be read.
 */
export async function readFrontmostTargetWith(helper: ComputerUseHelperClient): Promise<FrontmostTarget | null> {
  try {
    const front = (await helper.request("frontmostWindow", {}, { timeoutMs: 5_000 })) as { app?: FrontApp; window?: { title?: string } };
    const pid = front.app?.pid;
    return typeof pid === "number"
      ? {
          pid,
          name: front.app?.name ?? "The app",
          ...(front.app?.bundleId ? { bundleId: front.app.bundleId } : {}),
          ...(front.window?.title ? { windowTitle: front.window.title } : {}),
        }
      : null;
  } catch {
    return null;
  }
}

async function accessibilityGranted(helper: ComputerUseHelperClient): Promise<boolean> {
  // Preflight only (AXIsProcessTrusted): never shows the system prompt.
  const permissions = (await helper.request("permissions", {}, { timeoutMs: 5_000 })) as { accessibility?: unknown };
  return permissions.accessibility === true;
}

/**
 * Puts the text into the focused element with `insertFocusedText`: an Accessibility insertion at the
 * selection, or keystrokes when the element does not take one, measured so that a partial delivery
 * (Notes dropped the first typed chunk after a new note) is not reported as typed. An older helper
 * without the method types with `typeText`, unmeasured.
 */
async function insertIntoFocused(
  helper: ComputerUseHelperClient,
  pid: number,
  text: string,
): Promise<"inserted" | "no_text_field" | "secure_field" | "typing_unverified"> {
  let result: { inserted?: unknown; reason?: unknown };
  try {
    result = (await helper.request("insertFocusedText", { app: `pid:${pid}`, text }, { timeoutMs: TYPING_TIMEOUT_MS })) as typeof result;
  } catch (error) {
    if (!(error instanceof ComputerUseHelperError) || error.code !== "unknown_method") throw error;
    await helper.request("typeText", { app: `pid:${pid}`, text }, { timeoutMs: TYPING_TIMEOUT_MS });
    return "inserted";
  }
  if (result.inserted === true) return "inserted";
  if (result.reason === "secure_field") return "secure_field";
  if (result.reason === "no_text_field") return "no_text_field";
  return "typing_unverified";
}

export async function typeIntoFrontmostWith(
  helper: ComputerUseHelperClient,
  text: string,
  policy: FrontmostPolicy,
  target?: FrontmostTarget | null,
): Promise<FrontmostTypingResult> {
  const typed = dictationTypingText(text);
  if (typed.length > FRONTMOST_TYPING_MAX_CHARS) return { ok: false, code: "too_long" };
  try {
    if (!(await accessibilityGranted(helper))) return { ok: false, code: "accessibility_missing" };
    const front = (await helper.request("frontmostWindow", {}, { timeoutMs: 5_000 })) as { app?: FrontApp };
    const app = front.app ?? {};
    const name = app.name ?? "The app";
    if (policy.isOrvlet(app)) return { ok: false, code: "orvlet_frontmost" };
    if (app.pid === undefined) return { ok: false, code: "no_app" };
    if (policy.isForbidden({ name, ...(app.bundleId ? { bundleId: app.bundleId } : {}), pid: app.pid })) {
      return { ok: false, code: "app_forbidden", app: name };
    }
    // Only the app the user was in when the dictation started.
    if (target && target.pid !== app.pid) return { ok: false, code: "app_changed", app: target.name };
    // Only a focused text field: anywhere else typed characters would act as shortcuts.
    const focus = (await helper.request("focusedTextInput", { app: `pid:${app.pid}` }, { timeoutMs: 5_000 })) as {
      state?: unknown;
    };
    if (focus.state === "secure") return { ok: false, code: "secure_field", app: name };
    if (focus.state !== "editable") return { ok: false, code: "no_text_field", app: name };
    const delivered = await insertIntoFocused(helper, app.pid, typed);
    if (delivered !== "inserted") return { ok: false, code: delivered, app: name };
    // Keystrokes posted without Accessibility are dropped silently: a permission turned off while
    // typing means the text may not have arrived.
    if (!(await accessibilityGranted(helper))) return { ok: false, code: "accessibility_revoked", app: name };
    return { ok: true, app: name };
  } catch (error) {
    if (error instanceof ComputerUseHelperError && error.code === "accessibility_permission_missing") {
      return { ok: false, code: "accessibility_missing" };
    }
    policy.logger.warn(`[global-dictation] typing failed: ${error instanceof Error ? error.message : String(error)}`);
    return { ok: false, code: "typing_failed" };
  }
}

/** The notification when the text was copied instead of typed. */
export function copiedReason(result: Exclude<FrontmostTypingResult, { ok: true }>): string {
  switch (result.code) {
    case "accessibility_missing":
      return "Dictated text copied. Press ⌘V to paste. (To type it for you, allow Orvlet under Accessibility in Computer Use settings.)";
    case "accessibility_revoked":
      return "Dictated text copied. Press ⌘V to paste. (Accessibility was turned off while typing, so the text may not have arrived.)";
    case "orvlet_frontmost":
      return "Dictated text copied. Press ⌘V to paste. (Orvlet was in front; use its own dictation there.)";
    case "app_forbidden":
      return `Dictated text copied. Orvlet does not type into ${result.app ?? "this app"}.`;
    case "app_changed":
      return `Dictated text copied. Press ⌘V to paste. (${result.app ?? "The app you dictated into"} is no longer in front.)`;
    case "no_text_field":
      return `Dictated text copied. Press ⌘V to paste. (No text field was selected in ${result.app ?? "the app in front"}.)`;
    case "secure_field":
      return "Dictated text copied. Orvlet does not type into password fields.";
    case "typing_unverified":
      return `Dictated text copied. Press ⌘V to paste if any of it is missing. (Orvlet could not confirm that all of it arrived in ${result.app ?? "the app in front"}.)`;
    case "too_long":
      return "Dictated text copied. Press ⌘V to paste. (It is too long to type.)";
    default:
      return "Dictated text copied. Press ⌘V to paste.";
  }
}
