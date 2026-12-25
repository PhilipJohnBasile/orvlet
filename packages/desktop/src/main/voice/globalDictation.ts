// Dictate into any app (specs/global-transcription-hotkey.md): a Main-owned session of the one voice
// controller, toggled by a system-wide shortcut, whose final text is typed into the app that was in
// front when it started, or copied. Main never asks for the microphone here; refusals are
// notifications. The transcript goes to no model, task or log.
import { DEFAULT_GLOBAL_DICTATION_SHORTCUT, type VoiceEvent } from "@orvlet/shared";
import {
  createQuickEntryShortcutRegistration,
  type GlobalShortcutLike,
  type QuickEntrySettings,
} from "../desktopQuickEntry.js";
import type { VoiceController, VoiceSessionOwner } from "./voiceControllerTypes.js";
import {
  copiedReason,
  type FrontmostTarget,
  type FrontmostTypingResult,
} from "../computerUse/computerUseFrontmostTyping.js";

export { DEFAULT_GLOBAL_DICTATION_SHORTCUT } from "@orvlet/shared";

/**
 * How the text reached the user: typed into the app in front, or copied with the reason shown to the
 * user and the typing result's code (logged; the transcript never is).
 */
export type GlobalDictationDelivery =
  | { typed: true; app: string }
  | { typed: false; code: Exclude<FrontmostTypingResult, { ok: true }>["code"]; reason: string };

/** Esc while listening cancels the dictation (registered only while it listens). */
export const GLOBAL_DICTATION_CANCEL_SHORTCUT = "Escape";

export interface GlobalDictationDeps {
  controller(): Promise<VoiceController>;
  /** The app in front as the dictation starts; null when unknown (the text is then only copied). */
  frontmostTarget?(): Promise<FrontmostTarget | null>;
  /** Types into that app when allowed, otherwise copies (see the spec's "Delivery"). */
  deliver(text: string, target: FrontmostTarget | null): Promise<GlobalDictationDelivery>;
  /** A system-wide Esc for the time the dictation listens; false when it cannot be registered. */
  cancelShortcut?: { register(onCancel: () => void): boolean; unregister(): void };
  notify(body: string): void;
  logger: { info(message: string): void; warn(message: string): void };
}

export interface GlobalDictation {
  /** One press of the shortcut: start, or stop and deliver. */
  toggle(): Promise<void>;
  /** Esc: ends the dictation without delivering anything. */
  cancel(): Promise<void>;
  active(): boolean;
  /** A delivery in flight (tests wait for it). */
  settled(): Promise<void>;
}

/** Typed into the app in front when that works, otherwise copied with the reason (spec "Delivery"). */
export function createFrontmostDelivery(ports: {
  type: ((text: string, target: FrontmostTarget | null) => Promise<FrontmostTypingResult>) | null;
  copy: (text: string) => void;
}): (text: string, target: FrontmostTarget | null) => Promise<GlobalDictationDelivery> {
  return async (text, target) => {
    const typed: FrontmostTypingResult = ports.type ? await ports.type(text, target) : { ok: false, code: "typing_failed" };
    if (typed.ok) return { typed: true, app: typed.app };
    ports.copy(text);
    return { typed: false, code: typed.code, reason: copiedReason(typed) };
  };
}

/** Owner id of the global dictation (the wake-word listener is -1). */
export const GLOBAL_DICTATION_OWNER_ID = -2;

export function createGlobalDictation(deps: GlobalDictationDeps): GlobalDictation {
  let sessionId: string | null = null;
  let target: FrontmostTarget | null = null;
  let starting = false;
  let deliveryInFlight = false;
  let delivering: Promise<void> = Promise.resolve();
  let cancelRegistered = false;

  const releaseCancel = (): void => {
    if (!cancelRegistered) return;
    cancelRegistered = false;
    deps.cancelShortcut?.unregister();
  };

  const handleEnded = (event: Extract<VoiceEvent, { type: "ended" }>): void => {
    if (event.sessionId !== sessionId) return;
    sessionId = null;
    releaseCancel();
    const text = event.text.trim();
    const into = target;
    target = null;
    if (event.reason === "error") {
      // A lost microphone or a failed transcription: the partial text goes nowhere.
      deps.logger.info(`[global-dictation] ended with an error (${event.error?.code ?? "unknown"}); nothing delivered`);
      deps.notify(event.error?.message ?? "Dictation stopped because of an error.");
      return;
    }
    if (event.reason === "cancelled" || event.reason === "superseded") {
      deps.logger.info(`[global-dictation] ended (${event.reason}); nothing delivered`);
      return;
    }
    if (!text) {
      deps.logger.info("[global-dictation] nothing heard; nothing delivered");
      deps.notify("Nothing was heard.");
      return;
    }
    deliveryInFlight = true;
    delivering = (async () => {
      try {
        const result = await deps.deliver(text, into);
        // The outcome is logged, never the text.
        deps.logger.info(result.typed ? `[global-dictation] typed into ${result.app}` : `[global-dictation] copied (${result.code})`);
        if (!result.typed) deps.notify(result.reason);
      } catch (error: unknown) {
        deps.logger.warn(`[global-dictation] delivery failed: ${error instanceof Error ? error.message : String(error)}`);
        deps.notify("The dictated text could not be delivered.");
      } finally {
        deliveryInFlight = false;
      }
    })();
  };

  const owner: VoiceSessionOwner = {
    id: GLOBAL_DICTATION_OWNER_ID,
    send(event) {
      if (event.type === "ended") handleEnded(event);
    },
  };

  const cancel = async (): Promise<void> => {
    const current = sessionId;
    if (!current) return;
    releaseCancel();
    const controller = await deps.controller();
    const result = await controller.cancel(owner, current);
    if (!result.ok && sessionId === current) {
      sessionId = null;
      target = null;
    }
    deps.logger.info("[global-dictation] cancelled");
  };

  return {
    async toggle() {
      if (starting || deliveryInFlight) return;
      starting = true;
      try {
        const controller = await deps.controller();
        if (sessionId) {
          const current = sessionId;
          releaseCancel();
          const result = await controller.stop(owner, current);
          if (!result.ok && sessionId === current) {
            sessionId = null;
            target = null;
          }
          return;
        }
        // The app the user is in now is the only app the text may be typed into.
        const [result, front] = await Promise.all([
          controller.start(owner),
          deps.frontmostTarget ? deps.frontmostTarget().catch(() => null) : Promise.resolve(null),
        ]);
        if (!result.ok) {
          deps.logger.info(`[global-dictation] start refused (${result.code})`);
          deps.notify(result.message);
          return;
        }
        sessionId = result.sessionId;
        target = front;
        cancelRegistered = deps.cancelShortcut?.register(() => void cancel()) ?? false;
        deps.logger.info(`[global-dictation] listening${cancelRegistered ? " (Esc cancels)" : ""}`);
      } finally {
        starting = false;
      }
    },
    cancel,
    active: () => sessionId !== null,
    settled: () => delivering,
  };
}

/** The shortcut registration (macOS only), like the voice mode shortcut. */
export function createGlobalDictationShortcut(deps: {
  platform: NodeJS.Platform;
  globalShortcut: GlobalShortcutLike;
  dictation: GlobalDictation;
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
}) {
  const registration = createQuickEntryShortcutRegistration({
    globalShortcut: deps.globalShortcut,
    onTrigger: () => void deps.dictation.toggle(),
    logger: deps.logger,
    defaultShortcut: () => DEFAULT_GLOBAL_DICTATION_SHORTCUT,
    scope: "global-dictation",
  });
  return {
    applySettings(settings: QuickEntrySettings): void {
      registration.apply(deps.platform === "darwin" ? settings : { enabled: false });
    },
    setSuspended(suspended: boolean): void {
      registration.setSuspended(suspended);
    },
    status: () => ({ ...registration.status(), supported: deps.platform === "darwin" }),
    dispose(): void {
      registration.dispose();
    },
  };
}

export type GlobalDictationShortcut = ReturnType<typeof createGlobalDictationShortcut>;

/** Esc as a system-wide shortcut only while a global dictation listens. */
export function createGlobalDictationCancelShortcut(globalShortcut: GlobalShortcutLike) {
  return {
    register(onCancel: () => void): boolean {
      try {
        return globalShortcut.register(GLOBAL_DICTATION_CANCEL_SHORTCUT, onCancel);
      } catch {
        return false;
      }
    },
    unregister(): void {
      try {
        globalShortcut.unregister(GLOBAL_DICTATION_CANCEL_SHORTCUT);
      } catch {
        // Already gone.
      }
    },
  };
}
