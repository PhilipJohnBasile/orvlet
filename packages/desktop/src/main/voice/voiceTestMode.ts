import { isAbsolute } from "node:path";

/**
 * Whether an unpackaged build was asked to read a test audio file instead of the microphone. Global
 * dictation then never types into another app (specs/global-transcription-hotkey.md).
 */
export function isVoiceTestAudioRequested(input: { isPackaged: boolean; env: NodeJS.ProcessEnv }): boolean {
  const file = input.env.ORVLET_VOICE_TEST_AUDIO_FILE?.trim();
  return !input.isPackaged && Boolean(file && isAbsolute(file));
}

/**
 * Whether global dictation must only copy (never type into another app): the voice test mode, unless
 * the acceptance run also set `ORVLET_VOICE_TEST_DICTATION_TYPING=1` to prove typing into real apps
 * (specs/global-transcription-hotkey.md). Both switches are honored only by an unpackaged build.
 */
export function isGlobalDictationTypingSuppressed(input: { isPackaged: boolean; env: NodeJS.ProcessEnv }): boolean {
  if (!isVoiceTestAudioRequested(input)) return false;
  return input.env.ORVLET_VOICE_TEST_DICTATION_TYPING?.trim() !== "1";
}

/**
 * Test-mode switches, honored only by an unpackaged build (specs/voice-input.md,
 * specs/voice-conversation.md). A packaged app ignores them, so they can never replace the
 * microphone, the recognizer or a permission for a user.
 */
export async function resolveVoiceTestMode(input: {
  isPackaged: boolean;
  env: NodeJS.ProcessEnv;
  fileReadable(path: string): Promise<boolean>;
}): Promise<{
  testAudioFile: string | null;
  testMicrophone: "denied" | "restricted" | null;
  testTranscripts: string[] | null;
}> {
  if (input.isPackaged) return { testAudioFile: null, testMicrophone: null, testTranscripts: null };
  const file = input.env.ORVLET_VOICE_TEST_AUDIO_FILE?.trim();
  const microphone = input.env.ORVLET_VOICE_TEST_MICROPHONE?.trim();
  const testAudioFile = file && isAbsolute(file) && (await input.fileReadable(file)) ? file : null;
  const transcripts = input.env.ORVLET_VOICE_TEST_TRANSCRIPTS?.split("|")
    .map((text) => text.trim())
    .filter(Boolean)
    .slice(0, 50);
  return {
    testAudioFile,
    testMicrophone: microphone === "denied" || microphone === "restricted" ? microphone : null,
    // Only together with a test audio file: the scripted texts stand in for the recognizer.
    testTranscripts: testAudioFile && transcripts && transcripts.length > 0 ? transcripts : null,
  };
}

/**
 * The camera authorization a voice acceptance run reports instead of asking macOS
 * (`ORVLET_VOICE_TEST_CAMERA=granted|denied`, specs/voice-camera-context-v153-row-1216.md). Honored
 * only by an unpackaged build that also runs the voice test audio mode, so it can never stand in
 * for a user's camera permission. The camera itself is Chromium's (a fake device in fixtures).
 */
export function resolveVoiceTestCameraStatus(input: {
  isPackaged: boolean;
  env: NodeJS.ProcessEnv;
}): "granted" | "denied" | null {
  if (!isVoiceTestAudioRequested(input)) return null;
  const value = input.env.ORVLET_VOICE_TEST_CAMERA?.trim();
  return value === "granted" || value === "denied" ? value : null;
}
