/**
 * Dictation for one text target (specs/voice-input.md): drives the pure state machine, talks to
 * Main through IPlatformService, writes transcripts into the target and registers the target for
 * the dictation shortcuts. The microphone lives in Main's helper; this hook never touches it.
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { IPlatformService, VoiceEvent, VoicePermissionKind } from "@orvlet/shared";
import {
  dictationReducer,
  INITIAL_DICTATION_STATE,
  isDictationActive,
  resolveDictationReadiness,
  type DictationAction,
  type DictationState,
} from "@/lib/dictationState.js";
import type { DictationTarget } from "@/lib/dictationInsertion.js";
import { registerDictationController } from "@/lib/dictationShortcuts.js";
import { logger } from "@/logger.js";
import {
  consumeBufferedDictationForTarget,
  deliverPinnedDictationTranscript,
  dictationTargetKey,
  endPinnedDictationSession,
  registerDictationTargetSink,
  startPinnedDictationSession,
  type ContinuousDictationOrigin,
} from "@/voice/continuousDictationStore.js";

export interface DictationApi {
  state: DictationState;
  available: boolean;
  toggle(): void;
  begin(pushToTalk: boolean): void;
  stop(): void;
  cancel(): void;
  dismiss(): void;
  openPrivacySettings(): void;
}

/** The voice calls of IPlatformService that dictation uses (Quick Entry passes only these). */
export type VoiceDictationPlatform = Pick<
  IPlatformService,
  | "getVoiceStatus"
  | "requestVoicePermission"
  | "openVoicePrivacySettings"
  | "startVoiceDictation"
  | "stopVoiceDictation"
  | "cancelVoiceDictation"
  | "onVoiceDictationEvent"
  | "getVoicePreferences"
>;

function isVoicePlatform(platform: VoiceDictationPlatform | null | undefined): platform is VoiceDictationPlatform &
  Required<
    Pick<
      IPlatformService,
      | "getVoiceStatus"
      | "requestVoicePermission"
      | "startVoiceDictation"
      | "stopVoiceDictation"
      | "cancelVoiceDictation"
      | "onVoiceDictationEvent"
    >
  > {
  return Boolean(
    platform?.getVoiceStatus &&
      platform.requestVoicePermission &&
      platform.startVoiceDictation &&
      platform.stopVoiceDictation &&
      platform.cancelVoiceDictation &&
      platform.onVoiceDictationEvent,
  );
}

export function useDictation(options: {
  platform: VoiceDictationPlatform | null | undefined;
  target: DictationTarget;
  /** The element that contains the text field; used to route shortcuts to the focused target. */
  containerRef: RefObject<HTMLElement | null>;
  enabled?: boolean;
  /** Optional immutable origin target for cross-thread continuous dictation (WS-2E). */
  originTarget?: ContinuousDictationOrigin;
  /** Keep the dictation session pinned across task switches instead of cancelling on unmount. */
  preserveOnUnmount?: boolean;
}): DictationApi {
  const { platform, target, containerRef, originTarget, preserveOnUnmount = false } = options;
  const originTargetKey = originTarget ? dictationTargetKey(originTarget) : null;
  const originTargetRef = useRef(originTarget);
  originTargetRef.current = originTarget;
  const preserveOnUnmountRef = useRef(preserveOnUnmount);
  preserveOnUnmountRef.current = preserveOnUnmount;
  const available = options.enabled !== false && isVoicePlatform(platform);
  const [state, setState] = useState<DictationState>(INITIAL_DICTATION_STATE);
  const stateRef = useRef(state);
  const targetRef = useRef(target);
  targetRef.current = target;
  const pendingEventsRef = useRef<VoiceEvent[]>([]);

  const send = useCallback((action: DictationAction): DictationState => {
    const next = dictationReducer(stateRef.current, action);
    if (next !== stateRef.current) {
      stateRef.current = next;
      setState(next);
    }
    return next;
  }, []);

  const applyEvent = useCallback(
    (event: VoiceEvent) => {
      if (event.type === "transcript") {
        if (originTargetRef.current) {
          deliverPinnedDictationTranscript({
            sessionId: event.sessionId,
            text: event.text,
            isFinal: false,
          });
        } else {
          targetRef.current.update(event.text);
        }
        return;
      }
      if (event.reason === "cancelled") {
        if (originTargetRef.current) {
          endPinnedDictationSession(event.sessionId, "cancelled");
        } else {
          targetRef.current.revert();
        }
      } else {
        if (originTargetRef.current) {
          if (event.text) {
            deliverPinnedDictationTranscript({
              sessionId: event.sessionId,
              text: event.text,
              isFinal: true,
            });
          }
          endPinnedDictationSession(
            event.sessionId,
            event.reason === "error" ? "error" : "completed",
          );
        } else {
          if (event.text) targetRef.current.update(event.text);
          targetRef.current.commit();
        }
      }
      send({
        type: "ended",
        sessionId: event.sessionId,
        reason: event.reason,
        ...(event.error ? { message: event.error.message } : {}),
      });
    },
    [send],
  );

  const begin = useCallback(
    (pushToTalk: boolean) => {
      if (!isVoicePlatform(platform) || options.enabled === false) return;
      const started = send({ type: "begin", pushToTalk });
      if (started.phase !== "preparing" || started.attempt === 0) return;
      const attempt = started.attempt;
      const stale = () =>
        stateRef.current.attempt !== attempt ||
        (stateRef.current.phase !== "preparing" && stateRef.current.phase !== "requesting");
      targetRef.current.begin();
      pendingEventsRef.current = [];
      void (async () => {
        try {
          let status = await platform.getVoiceStatus();
          const asked = new Set<VoicePermissionKind>();
          for (;;) {
            if (stale()) return;
            const readiness = resolveDictationReadiness(status);
            if (readiness.kind === "requestPermission") {
              if (asked.has(readiness.permission)) {
                send({ type: "permissionDenied", attempt, kind: readiness.permission });
                return;
              }
              asked.add(readiness.permission);
              send({ type: "permissionPrompt", attempt, kind: readiness.permission });
              status = await platform.requestVoicePermission(readiness.permission);
              send({ type: "permissionGranted", attempt });
              continue;
            }
            if (readiness.kind === "permissionDenied") {
              send({ type: "permissionDenied", attempt, kind: readiness.permission });
              return;
            }
            if (readiness.kind === "unavailable") {
              send({ type: "unavailable", attempt, language: readiness.language, downloadable: readiness.downloadable });
              return;
            }
            if (readiness.kind === "error") {
              send({ type: "failed", attempt, message: readiness.message });
              return;
            }
            break;
          }
          const result = await platform.startVoiceDictation();
          if (stale()) {
            // Released or cancelled while starting: end the session nobody wants.
            if (result.ok) void platform.cancelVoiceDictation(result.sessionId);
            return;
          }
          if (!result.ok) {
            if (result.code === "microphone_permission_missing" || result.code === "speech_permission_missing") {
              send({
                type: "permissionDenied",
                attempt,
                kind: result.code === "microphone_permission_missing" ? "microphone" : "speechRecognition",
              });
            } else if (result.code === "language_unavailable" || result.code === "language_not_installed") {
              send({
                type: "unavailable",
                attempt,
                language: status.language?.resolved ?? status.language?.requested ?? "this language",
                downloadable: result.code === "language_not_installed",
              });
            } else {
              send({ type: "failed", attempt, message: result.message });
            }
            return;
          }
          if (originTargetRef.current) {
            startPinnedDictationSession({
              sessionId: result.sessionId,
              origin: originTargetRef.current,
            });
          }
          send({ type: "started", attempt, sessionId: result.sessionId });
          const early = pendingEventsRef.current.filter((event) => event.sessionId === result.sessionId);
          pendingEventsRef.current = [];
          for (const event of early) applyEvent(event);
        } catch (error) {
          logger.warn("[voice] dictation start failed", error);
          send({ type: "failed", attempt, message: "Dictation could not start." });
        }
      })();
    },
    [applyEvent, options.enabled, platform, send],
  );

  const stop = useCallback(() => {
    const current = stateRef.current;
    if (current.phase === "listening" && current.sessionId && isVoicePlatform(platform)) {
      const sessionId = current.sessionId;
      send({ type: "stop" });
      void platform.stopVoiceDictation(sessionId).then((result) => {
        if (!result.ok && stateRef.current.sessionId === sessionId) {
          targetRef.current.commit();
          send({ type: "ended", sessionId, reason: "error", message: result.message });
        }
      });
      return;
    }
    send({ type: "stop" });
  }, [platform, send]);

  const cancel = useCallback(() => {
    const current = stateRef.current;
    if (!isDictationActive(current.phase)) return;
    send({ type: "cancel" });
    targetRef.current.revert();
    if (current.sessionId && isVoicePlatform(platform)) void platform.cancelVoiceDictation(current.sessionId);
  }, [platform, send]);

  const toggle = useCallback(() => {
    const phase = stateRef.current.phase;
    if (phase === "listening" || phase === "preparing" || phase === "requesting") stop();
    else if (phase !== "processing") begin(false);
  }, [begin, stop]);

  const dismiss = useCallback(() => {
    send({ type: "dismiss" });
  }, [send]);

  const openPrivacySettings = useCallback(() => {
    void platform?.openVoicePrivacySettings?.(stateRef.current.permission ?? "microphone");
  }, [platform]);

  // Events of this window's session. Main sends a session's events only to the window that started it.
  useEffect(() => {
    if (!isVoicePlatform(platform)) return;
    return platform.onVoiceDictationEvent((event) => {
      const current = stateRef.current;
      if (event.sessionId === current.sessionId) {
        applyEvent(event);
      } else if (current.phase === "preparing") {
        // The start reply has not arrived yet.
        pendingEventsRef.current.push(event);
      }
    });
  }, [applyEvent, platform]);

  // Shortcut routing.
  useEffect(() => {
    if (!available) return;
    return registerDictationController({
      element: () => containerRef.current,
      phase: () => stateRef.current.phase,
      begin,
      stop,
      cancel,
    });
  }, [available, begin, cancel, containerRef, stop]);

  // Register live draft sink & flush any transcripts buffered while this origin was unmounted (WS-2E).
  useEffect(() => {
    if (!originTargetKey) return;
    const unregister = registerDictationTargetSink(originTargetKey, {
      onTranscript: (text, isFinal) => {
        targetRef.current.update(text);
        if (isFinal) targetRef.current.commit();
      },
      onRevert: () => targetRef.current.revert(),
    });
    const buffered = consumeBufferedDictationForTarget(originTargetKey);
    if (buffered) {
      targetRef.current.begin();
      targetRef.current.update(buffered);
      targetRef.current.commit();
    }
    return unregister;
  }, [originTargetKey]);

  // A target that goes away ends its session unless cross-thread preservation is active.
  useEffect(
    () => () => {
      if (preserveOnUnmountRef.current) return;
      const current = stateRef.current;
      if (current.sessionId && isVoicePlatform(platform)) {
        endPinnedDictationSession(current.sessionId, "cancelled");
        void platform.cancelVoiceDictation(current.sessionId);
      }
    },
    [platform],
  );

  return { state, available, toggle, begin, stop, cancel, dismiss, openPrivacySettings };
}
