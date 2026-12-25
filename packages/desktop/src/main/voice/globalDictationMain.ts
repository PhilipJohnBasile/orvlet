// Main wiring of "Dictate into any app" (specs/global-transcription-hotkey.md): the voice controller,
// the Computer Use helper's typing, the clipboard fallback, Esc to cancel and a native notification.
import { clipboard, globalShortcut, Notification } from "electron";
import type { ComputerUseController } from "../computerUse/computerUseController.js";
import {
  createFrontmostDelivery,
  createGlobalDictation,
  createGlobalDictationCancelShortcut,
  createGlobalDictationShortcut,
} from "./globalDictation.js";
import type { VoiceController } from "./voiceControllerTypes.js";

type Logger = { info: (message: string) => void; warn: (message: string) => void };

export function createDesktopGlobalDictation(options: {
  voice: Promise<VoiceController>;
  computerUse: Promise<ComputerUseController> | null;
  /**
   * Voice test mode (an unpackaged build reading `ORVLET_VOICE_TEST_AUDIO_FILE`, specs/voice-input.md):
   * the dictated text is only copied, never typed into another app.
   */
  hermetic: boolean;
  logger: Logger;
}) {
  const computerUse = options.hermetic ? null : options.computerUse;
  if (options.hermetic) options.logger.warn("[global-dictation] test mode: dictated text is copied, never typed");
  const dictation = createGlobalDictation({
    controller: () => options.voice,
    ...(computerUse ? { frontmostTarget: async () => (await computerUse).frontmostAppForDictation() } : {}),
    deliver: createFrontmostDelivery({
      type: computerUse ? async (text, target) => (await computerUse).typeIntoFrontmostApp(text, target) : null,
      copy: (text) => clipboard.writeText(text),
    }),
    cancelShortcut: createGlobalDictationCancelShortcut(globalShortcut),
    notify: (body) => {
      if (!Notification.isSupported()) return;
      new Notification({ title: "Dictation", body, silent: true }).show();
    },
    logger: options.logger,
  });
  return createGlobalDictationShortcut({
    platform: process.platform,
    globalShortcut,
    dictation,
    logger: {
      info: (...args: unknown[]) => options.logger.info(args.map(String).join(" ")),
      warn: (...args: unknown[]) => options.logger.warn(args.map(String).join(" ")),
    },
  });
}
