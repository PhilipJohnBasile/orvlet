import { voiceSessionRequestSchema, type AppshotDelivery } from "@orvlet/shared";
import type { IpcMainInvokeEvent } from "electron";
import type { AppshotCaptureResult } from "../computerUse/computerUseAppshotCapture.js";

/** Main-side gate for one voice-requested Appshot (specs/voice-screen-context.md). */
export function createVoiceScreenContextHandler(options: {
  /** Current top-level main/task renderer WebContents only; auxiliary and embedded renderers are excluded. */
  allowedSenderIds(): ReadonlySet<number>;
  /** Reads the persisted opt-in. A settings read failure is treated as disabled. */
  enabled(): Promise<boolean>;
  /** Checks exact owner, session ID, conversation mode, and active state in the voice controller. */
  ownsActiveConversation(ownerId: number, sessionId: string): boolean | Promise<boolean>;
  captureFrontmostWindow(): Promise<AppshotCaptureResult>;
  now?(): number;
}): (event: Pick<IpcMainInvokeEvent, "sender">, payload: unknown) => Promise<AppshotDelivery> {
  const now = options.now ?? Date.now;
  const authorized = async (senderId: number, sessionId: string): Promise<boolean> => {
    if (!options.allowedSenderIds().has(senderId)) return false;
    let enabled = false;
    try {
      enabled = await options.enabled();
    } catch {
      // Fail closed if the stored screen-context setting cannot be read.
    }
    if (!enabled || !options.allowedSenderIds().has(senderId)) return false;
    if (!(await options.ownsActiveConversation(senderId, sessionId))) return false;
    return options.allowedSenderIds().has(senderId);
  };

  return async (event, payload) => {
    const request = voiceSessionRequestSchema.safeParse(payload);
    if (!request.success) return { ok: false, code: "not_supported" };
    const senderId = event.sender.id;
    if (!(await authorized(senderId, request.data.sessionId))) return { ok: false, code: "not_supported" };

    let result: AppshotCaptureResult;
    try {
      result = await options.captureFrontmostWindow();
    } catch {
      return { ok: false, code: "screenshot_failed" };
    }
    if (!result.ok) return result;
    if (!(await authorized(senderId, request.data.sessionId))) return { ok: false, code: "not_supported" };
    return { ...result, capturedAt: now() };
  };
}
