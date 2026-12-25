// Screen context for voice mode (specs/voice-screen-context.md): whether an utterance asks about the
// screen, and the one capture + upload of the window in front. The capture port is the Appshots
// capture in Main (preflight only); there is no permission request in these ports.
import { describeAppshotFailure, type AppshotDelivery } from "@orvlet/shared";
import type { AttachmentRef } from "@orvlet/shared/orvlet-protocol-v4";

// Explicit phrases only: the word "screen" alone ("the login screen", "screen reader") never counts.
const SCREEN_PHRASES = [
  /\bon (?:my|the) screen\b/iu,
  /\bwhat(?:'s|’s| is) on screen\b/iu,
  /\b(?:look at|see|at) my screen\b/iu,
  /\bthis window\b/iu,
  /\bwhat am i looking at\b/iu,
  /\bwhat(?:'s|’s| is) in front of me\b/iu,
];

/** True when the utterance asks the model to look at the screen. */
export function voiceUtteranceWantsScreen(text: string): boolean {
  return SCREEN_PHRASES.some((phrase) => phrase.test(text));
}

export type VoiceScreenAttachment =
  | { kind: "none" }
  | { kind: "attached"; attachment: AttachmentRef; app: string }
  | { kind: "failed"; message: string };

/** Captures the window in front and uploads it as one attachment, when the setting and the words ask for it. */
export async function prepareVoiceScreenAttachment(input: {
  enabled: boolean;
  text: string;
  voiceSessionId: string;
  capture: ((voiceSessionId: string) => Promise<AppshotDelivery>) | undefined;
  upload: (image: { fileName: string; mimeType: string; dataBase64: string; sizeBytes: number }) => Promise<AttachmentRef | null>;
}): Promise<VoiceScreenAttachment> {
  if (!input.enabled || !voiceUtteranceWantsScreen(input.text)) return { kind: "none" };
  if (!input.capture) return { kind: "failed", message: "The screen was not attached: screen capture is not available here." };
  let delivery: AppshotDelivery;
  try {
    delivery = await input.capture(input.voiceSessionId);
  } catch {
    delivery = { ok: false, code: "screenshot_failed" };
  }
  if (!delivery.ok) return { kind: "failed", message: `The screen was not attached: ${describeAppshotFailure(delivery.code, delivery.app)}` };
  const extension = delivery.mimeType === "image/png" ? "png" : "jpg";
  try {
    const attachment = await input.upload({
      fileName: `Screen ${delivery.app.replace(/[\\/:*?"<>|]+/gu, " ").trim().slice(0, 60) || "window"}.${extension}`,
      mimeType: delivery.mimeType,
      dataBase64: delivery.data,
      sizeBytes: Math.floor((delivery.data.length * 3) / 4) - (delivery.data.endsWith("==") ? 2 : delivery.data.endsWith("=") ? 1 : 0),
    });
    if (!attachment) return { kind: "failed", message: "The screen was not attached: the image could not be uploaded." };
    return { kind: "attached", attachment, app: delivery.app };
  } catch (error) {
    return { kind: "failed", message: `The screen was not attached: ${error instanceof Error ? error.message : String(error)}` };
  }
}
