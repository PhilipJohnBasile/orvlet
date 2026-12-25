// Screen region capture result shared by Main and the composer (specs/appshots.md, row 1844).

export type ScreenRegionFailureCode =
  | "not_supported"
  | "screen_recording_permission_missing"
  | "busy"
  | "capture_failed"
  | "cancelled"
  | "too_large";

export type ScreenRegionResult =
  | { ok: true; mimeType: "image/png"; data: string; capturedAt: number; fileName: string }
  | { ok: false; code: ScreenRegionFailureCode };

function two(value: number): string {
  return String(value).padStart(2, "0");
}

/** `Screen region 2026-10-24 14.03.09.png`: no slash or colon, so it is a safe attachment name. */
export function screenRegionFileName(date: Date): string {
  return `Screen region ${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}.${two(date.getMinutes())}.${two(date.getSeconds())}.png`;
}

/** English message for a failed capture; `cancelled` has none (nothing to report). */
export function describeScreenRegionFailure(code: ScreenRegionFailureCode): string | null {
  switch (code) {
    case "cancelled":
      return null;
    case "screen_recording_permission_missing":
      return "Capturing a screen region needs the Screen Recording permission. Grant it to Orvlet in System Settings → Privacy & Security → Screen & System Audio Recording, then restart Orvlet.";
    case "not_supported":
      return "Capturing a screen region is available on macOS only.";
    case "busy":
      return "A screen region selection is already open.";
    case "too_large":
      return "The selected region is too large to attach. Choose a smaller region.";
    case "capture_failed":
      return "The screen region could not be captured. Try again.";
  }
}
