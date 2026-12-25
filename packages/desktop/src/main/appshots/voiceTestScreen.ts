import { isAbsolute } from "node:path";
import type { AppshotCaptureResult } from "../computerUse/computerUseAppshotCapture.js";

/**
 * Voice screen-context test mode (specs/voice-screen-context.md, "Verification"). Honored only by an
 * unpackaged build and only together with the voice test audio file, so it can never stand in for a
 * user's screen: `ORVLET_VOICE_TEST_SCREEN_IMAGE` (an absolute PNG path) is returned as the window in
 * front instead of an Appshot, after `ORVLET_VOICE_TEST_SCREEN_DELAY_MS` (0-30 000 ms). Main's
 * opt-in, sender and voice-session checks run unchanged before and after it.
 */
export interface VoiceTestScreen {
  readonly data: string;
  readonly width: number;
  readonly height: number;
  readonly delayMs: number;
}

const PNG_SIGNATURE = "89504e470d0a1a0a";
export const VOICE_TEST_SCREEN_MAX_DELAY_MS = 30_000;
export const VOICE_TEST_SCREEN_APP = "Voice test screen";

export async function resolveVoiceTestScreen(input: {
  isPackaged: boolean;
  env: NodeJS.ProcessEnv;
  readFile(path: string): Promise<Uint8Array>;
}): Promise<VoiceTestScreen | null> {
  if (input.isPackaged) return null;
  const audio = input.env.ORVLET_VOICE_TEST_AUDIO_FILE?.trim();
  const path = input.env.ORVLET_VOICE_TEST_SCREEN_IMAGE?.trim();
  if (!audio || !isAbsolute(audio) || !path || !isAbsolute(path)) return null;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(await input.readFile(path));
  } catch {
    return null;
  }
  // PNG only: signature, then the IHDR chunk's width and height.
  if (bytes.length < 24 || bytes.subarray(0, 8).toString("hex") !== PNG_SIGNATURE || bytes.subarray(12, 16).toString("latin1") !== "IHDR") return null;
  const requested = Number.parseInt(input.env.ORVLET_VOICE_TEST_SCREEN_DELAY_MS?.trim() ?? "0", 10);
  const delayMs = Number.isFinite(requested) ? Math.min(Math.max(requested, 0), VOICE_TEST_SCREEN_MAX_DELAY_MS) : 0;
  return { data: bytes.toString("base64"), width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), delayMs };
}

/** The test image as an Appshot result, after the configured delay. */
export async function captureVoiceTestScreen(
  screen: VoiceTestScreen,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<AppshotCaptureResult> {
  if (screen.delayMs > 0) await wait(screen.delayMs);
  return {
    ok: true,
    app: VOICE_TEST_SCREEN_APP,
    windowTitle: "Test window",
    mimeType: "image/png",
    data: screen.data,
    width: screen.width,
    height: screen.height,
  };
}
