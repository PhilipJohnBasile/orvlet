// Attaches a screen region the user selected (specs/appshots.md, "Capture a screen region", row 1844).
import { describeScreenRegionFailure, type ScreenRegionResult } from "@orvlet/shared";
import { base64ImageToFile } from "./imageAddToChat.js";

export type ScreenRegionAttachOutcome =
  | { kind: "attached"; file: File }
  | { kind: "cancelled" }
  | { kind: "failed"; message: string; offerPermissionSettings: boolean };

/** Turns the capture result into the composer attachment, or the message to show. Pure but for File. */
export function screenRegionAttachment(result: ScreenRegionResult): ScreenRegionAttachOutcome {
  if (result.ok) return { kind: "attached", file: base64ImageToFile(result.data, result.mimeType, result.fileName) };
  const message = describeScreenRegionFailure(result.code);
  if (message === null) return { kind: "cancelled" };
  return { kind: "failed", message, offerPermissionSettings: result.code === "screen_recording_permission_missing" };
}
