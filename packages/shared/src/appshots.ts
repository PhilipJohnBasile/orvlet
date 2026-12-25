/**
 * Appshots (specs/appshots.md): a global shortcut captures the frontmost window of another app into
 * the composer. Contracts shared by Main, the preload and the renderer.
 */
import { z } from "zod";

/** Default Appshots shortcut: ⇧⌘2 (next to the system's ⇧⌘3/4/5 screenshot shortcuts). */
export const DEFAULT_APPSHOT_SHORTCUT = "CmdOrCtrl+Shift+2";

export function defaultAppshotShortcut(): string {
  return DEFAULT_APPSHOT_SHORTCUT;
}

export const appshotFailureCodeSchema = z.enum([
  "not_supported",
  "helper_unavailable",
  "screen_recording_permission_missing",
  "orvlet_frontmost",
  "app_forbidden",
  "no_window",
  "screenshot_failed",
]);
export type AppshotFailureCode = z.infer<typeof appshotFailureCodeSchema>;

/** Main → renderer: the captured image, or why nothing was captured. */
export const appshotDeliverySchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      app: z.string().max(256),
      windowTitle: z.string().max(512).optional(),
      mimeType: z.enum(["image/jpeg", "image/png"]),
      /** Base64 image data. */
      data: z.string().min(1).max(32 * 1024 * 1024),
      width: z.number().int().positive().max(20_000),
      height: z.number().int().positive().max(20_000),
      capturedAt: z.number().int().nonnegative(),
      /**
       * The window's accessibility text, only when Settings → Appshots → Include app text is on
       * (specs/appshots.md, row 3151). The chip in the draft shows it; a sent message carries it
       * alongside the image.
       */
      appText: z.string().max(24_000).optional(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      code: appshotFailureCodeSchema,
      app: z.string().max(256).optional(),
    })
    .strict(),
]);
export type AppshotDelivery = z.infer<typeof appshotDeliverySchema>;

/** English message shown in the window for a failed capture. */
export function describeAppshotFailure(code: AppshotFailureCode, app?: string): string {
  switch (code) {
    case "screen_recording_permission_missing":
      return "Window capture needs the Screen Recording permission. Grant it to Orvlet in System Settings → Privacy & Security → Screen & System Audio Recording, then restart Orvlet.";
    case "orvlet_frontmost":
      return "Switch to the app you want to capture, then press the window capture shortcut.";
    case "app_forbidden":
      return `Window capture never captures ${app ?? "this app"}, for safety reasons.`;
    case "no_window":
      return `${app ?? "The front app"} has no window to capture.`;
    case "helper_unavailable":
      return "Window capture is unavailable in this build: the screen capture helper is not installed.";
    case "not_supported":
      return "Window capture is available on macOS 14 or later only.";
    case "screenshot_failed":
      return "The window could not be captured. Try again.";
  }
}

/** One accessibility element as the tree text needs it (the helper's element, narrowed). */
export interface AppshotTextElement {
  depth: number;
  role: string;
  title?: string | null;
  value?: string | null;
  description?: string | null;
}

export const APPSHOT_APP_TEXT_MAX_CHARS = 20_000;
/** Appended when the tree text hit the cap; the intake reads it back as the chip's "clipped" flag. */
export const APPSHOT_APP_TEXT_TRUNCATION_MARKER = "… text truncated";
/** Row 3306 (specs/computer-use.md): hard AX recursion depth ceiling matching Swift `defaultMaxTreeRecursionDepth`. */
export const APPSHOT_MAX_AX_DEPTH = 64;
/** Row 3306: hard element-count cap guarding against cyclic or runaway helper AX output. */
export const APPSHOT_MAX_ELEMENTS = 2_000;

const PRIVACY_INDICATOR_SYSTEM_BUNDLE_IDS: ReadonlySet<string> = new Set([
  "com.apple.controlcenter",
  "com.apple.screencaptureui",
  "com.apple.windowmanager",
  "com.apple.systemuiserver",
]);

const PRIVACY_INDICATOR_SYSTEM_OWNERS: ReadonlySet<string> = new Set([
  "control center",
  "controlcenter",
  "screencaptureui",
  "window server",
  "windowserver",
  "windowmanager",
  "systemuiserver",
  "screencapturekit",
]);

const EXACT_PRIVACY_INDICATOR_TITLES: ReadonlySet<string> = new Set([
  "statusindicator",
  "privacy indicator",
  "privacyindicator",
  "window privacy indicator",
  "scprivacyindicator",
  "screen recording indicator",
  "screenrecordingindicator",
  "screen capture indicator",
  "screencaptureindicator",
  "recording indicator",
  "recordingindicator",
  "capture indicator",
  "captureindicator",
  "screen sharing indicator",
  "screensharingindicator",
  "screencapturekit privacy indicator",
  "screencapturekit indicator",
  "microphone indicator",
  "camera indicator",
]);

/**
 * TypeScript defense-in-depth mirror of Swift `isPrivacyIndicatorWindow` (specs/computer-use.md,
 * row 3306): identifies macOS ScreenCaptureKit / Control Center privacy indicator pills so
 * Appshots never capture system indicator overlays even against older helper binaries.
 */
export function isAppshotPrivacyIndicatorWindow(info: {
  readonly title?: string | null;
  readonly ownerName?: string | null;
  readonly ownerBundleId?: string | null;
  readonly layer?: number;
}): boolean {
  const bundle = info.ownerBundleId?.trim().toLowerCase() ?? "";
  const owner = info.ownerName?.trim().toLowerCase() ?? "";
  const title = info.title?.trim().toLowerCase() ?? "";

  if (bundle === "com.apple.screencaptureui" || owner === "screencaptureui") return true;
  if (title && EXACT_PRIVACY_INDICATOR_TITLES.has(title)) return true;

  const isSystemOwner =
    (bundle.length > 0 && PRIVACY_INDICATOR_SYSTEM_BUNDLE_IDS.has(bundle)) ||
    (owner.length > 0 && PRIVACY_INDICATOR_SYSTEM_OWNERS.has(owner));
  if (isSystemOwner) {
    if (title) {
      if (
        title.includes("indicator") ||
        title.includes("privacy") ||
        title.includes("recording") ||
        title.includes("capture") ||
        title === "item-0"
      ) {
        return true;
      }
    } else if ((info.layer ?? 0) !== 0) {
      return true;
    }
  }
  return false;
}

/**
 * Bounds raw helper AX element arrays to `APPSHOT_MAX_ELEMENTS` and drops/clamps invalid depths
 * (`0..APPSHOT_MAX_AX_DEPTH`) before formatting Appshot window text (row 3306).
 */
export function sanitizeAppshotElements(
  rawElements: readonly unknown[],
  maxElements = APPSHOT_MAX_ELEMENTS,
): AppshotTextElement[] {
  const cap = Math.max(0, Math.min(rawElements.length, Math.trunc(maxElements)));
  const out: AppshotTextElement[] = [];
  for (let i = 0; i < cap; i += 1) {
    const raw = rawElements[i];
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const rawDepth = typeof item.depth === "number" && Number.isFinite(item.depth) ? Math.trunc(item.depth) : 0;
    if (rawDepth < 0 || rawDepth > APPSHOT_MAX_AX_DEPTH) continue;
    out.push({
      depth: rawDepth,
      role: typeof item.role === "string" && item.role.trim() ? item.role : "element",
      ...(typeof item.title === "string" ? { title: item.title } : {}),
      ...(typeof item.value === "string" ? { value: item.value } : {}),
      ...(typeof item.description === "string" ? { description: item.description } : {}),
    });
  }
  return out;
}

function clip(value: string | null | undefined): string {
  return (value ?? "").replace(/"/gu, "'").replace(/\s+/gu, " ").trim().slice(0, 200);
}

/**
 * Formats a helper `getAppState` element list as the window text an Appshot attaches
 * (specs/appshots.md, "Include app text"): one `- <role> "<title>" <value or description>` line per
 * element, indented by depth, capped at `maxChars` with a truncation marker. Elements without any
 * words add nothing. Returns "" when the tree carries no text.
 */
export function formatAppshotAppText(
  elements: readonly AppshotTextElement[],
  maxChars = APPSHOT_APP_TEXT_MAX_CHARS,
): string {
  const lines: string[] = [];
  let used = 0;
  let truncated = false;
  for (const element of elements) {
    const title = clip(element.title);
    const detail = clip(element.value) || clip(element.description);
    if (!title && !detail) continue;
    const indent = "  ".repeat(Math.max(0, Math.min(element.depth, 12)));
    const line = `${indent}- ${element.role}${title ? ` "${title}"` : ""}${detail ? `: ${detail}` : ""}`;
    if (used + line.length + 1 > maxChars) {
      truncated = true;
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  if (lines.length === 0) return "";
  const text = lines.join("\n");
  return truncated ? `${text}\n${APPSHOT_APP_TEXT_TRUNCATION_MARKER}` : text;
}

/** Attachment file name: `Window capture <App> <HH-MM-SS>.<ext>`, safe for any file system. */
export function appshotFileName(app: string, capturedAt: Date, mimeType: string): string {
  const printable = [...app].filter((character) => character.charCodeAt(0) >= 0x20).join("");
  const safeApp = printable.replace(/[\\/:*?"<>|]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 60) || "App";
  const pad = (value: number) => String(value).padStart(2, "0");
  const time = `${pad(capturedAt.getHours())}-${pad(capturedAt.getMinutes())}-${pad(capturedAt.getSeconds())}`;
  return `Window capture ${safeApp} ${time}.${mimeType === "image/png" ? "png" : "jpg"}`;
}
