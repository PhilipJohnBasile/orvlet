// The system-wide voice mode shortcut (specs/voice-conversation.md, "Entry points"): off until the
// user turns it on. Pressed anywhere, it brings the front Orvlet window forward and asks it to start
// or stop voice mode; the window's task pane owns the conversation. Main never opens the microphone
// here: the renderer starts voice mode through the ordinary IPC, with its permission checks.
import { DEFAULT_VOICE_MODE_GLOBAL_SHORTCUT, type VoiceModeShortcutStatus } from "@orvlet/shared";
import {
  createQuickEntryShortcutRegistration,
  type GlobalShortcutLike,
  type QuickEntrySettings,
} from "../desktopQuickEntry.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export interface VoiceModeTargetWindow {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  webContents: { isDestroyed(): boolean; send(channel: string, payload: unknown): void };
}

export function createVoiceModeShortcut(deps: {
  platform: NodeJS.Platform;
  globalShortcut: GlobalShortcutLike;
  /** The focused main window, else the most recently focused one. */
  targetWindow(): VoiceModeTargetWindow | null;
  channel: string;
  logger: Logger;
  now?(): number;
}) {
  const now = deps.now ?? Date.now;

  /** One press: the target window comes forward and toggles voice mode. False when there is none. */
  const trigger = (): boolean => {
    const window = deps.targetWindow();
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) {
      deps.logger.warn("[voice-mode] no window for the voice mode shortcut");
      return false;
    }
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    window.webContents.send(deps.channel, { at: now() });
    return true;
  };

  const registration = createQuickEntryShortcutRegistration({
    globalShortcut: deps.globalShortcut,
    onTrigger: () => void trigger(),
    logger: deps.logger,
    defaultShortcut: () => DEFAULT_VOICE_MODE_GLOBAL_SHORTCUT,
    scope: "voice-mode",
  });

  return {
    trigger,
    applySettings(settings: QuickEntrySettings): void {
      // Voice input is macOS only: elsewhere the shortcut is never registered.
      registration.apply(deps.platform === "darwin" ? settings : { enabled: false });
    },
    setSuspended(suspended: boolean): void {
      registration.setSuspended(suspended);
    },
    status(): VoiceModeShortcutStatus {
      const status = registration.status();
      return { ...status, supported: deps.platform === "darwin" };
    },
    dispose(): void {
      registration.dispose();
    },
  };
}

export type VoiceModeShortcut = ReturnType<typeof createVoiceModeShortcut>;
