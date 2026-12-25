import { randomUUID } from "node:crypto";
import {
  voiceHelperStartResultSchema,
  type VoiceCommandResult,
  type VoiceConversationStartResult,
  type VoiceEvent,
  type VoiceHelperEvent,
  type VoiceMicPurpose,
  type VoiceStartResult,
} from "@orvlet/shared";
import { createVoiceActivityDetector } from "./voiceActivity.js";
import {
  decodeRecording,
  failure,
  purposeOf,
  voiceControllerUnsupportedReason,
  START_TIMEOUT_MS,
  STOP_TIMEOUT_MS,
  WAKE_OWNER,
  type Session,
  type VoiceController,
  type VoiceControllerOptions,
  type VoiceSessionOwner,
  type VoiceSessionPreferences,
} from "./voiceControllerTypes.js";
import { createConversationRuntime, type ConversationRuntimeContext } from "./voiceConversationRuntime.js";
import { conversationHearing, wakeSessionPlan } from "./voiceHearingRoute.js";
import { attachLocalWhisperRealtime, finishLocalWhisperTurn, localWhisperRefusal } from "./voiceLocalWhisper.js";
import { createRecordTranscription, dictationPlan, type DictationPurpose } from "./voiceRecordTranscription.js";
import {
  cleanedText,
  createRecentDictations,
  describeInput,
  isActiveConversationOwner,
  notifyVoiceSessionEnded,
  sessionInputParams,
} from "./voiceSessionExtras.js";
import { createVoiceStatusQueries } from "./voiceStatusQueries.js";
import { mapVoiceWordTimestamps } from "./voiceTranscriptWordTimings.js";
import type { VoiceHelperClient } from "./voiceHelperClient.js";

export type { VoiceController, VoiceControllerOptions, VoiceSessionOwner } from "./voiceControllerTypes.js";

/**
 * The single owner of the microphone session in Electron Main (specs/voice-input.md,
 * specs/voice-conversation.md): a dictation, a voice conversation or the wake-word listener. It
 * knows which window started the session, routes that session's events only to it, and refuses
 * stop or cancel from anyone else. It holds no draft or task state. Free of Electron imports for
 * tests.
 */

export function createVoiceController(options: VoiceControllerOptions): VoiceController {
  let helper: VoiceHelperClient | null = null;
  let current_: Session | null = null;
  let reportedPurpose: VoiceMicPurpose | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const now = options.now ?? Date.now;
  /** Settings → Voice → Recent dictations (specs/voice-input.md). */
  const recent = createRecentDictations(now);
  const testTranscripts =
    options.testAudioFile && options.testTranscripts && options.testTranscripts.length > 0
      ? [...options.testTranscripts]
      : null;

  /** The one session. Every change goes through here so the microphone indicator follows it. */
  /** Explicit starts in progress: the wake listener never starts, and the brief gap is not reported. */
  let explicitStarts = 0;
  const reportPurpose = (): void => {
    if (explicitStarts > 0) return;
    const purpose = purposeOf(current_);
    if (purpose !== reportedPurpose) {
      reportedPurpose = purpose;
      options.onMicStateChange?.(purpose);
    }
  };
  const setSession = (next: Session | null): void => {
    current_ = next;
    reportPurpose();
  };
  const getSession = (): Session | null => current_;
  /** Runs an explicit start; the microphone state is reported once, when it is settled. */
  const explicitStart = async <T>(run: () => Promise<T>): Promise<T> => {
    explicitStarts += 1;
    try {
      return await run();
    } finally {
      explicitStarts -= 1;
      reportPurpose();
    }
  };

  const endSession = (current: Session, event: Omit<Extract<VoiceEvent, { type: "ended" }>, "sessionId" | "type">): void => {
    if (getSession() !== current) return;
    setSession(null);
    current.abort?.abort();
    current.realtime?.cancel();
    current.pendingAudio = [];
    if (event.reason === "stopped" || event.reason === "timeLimit") recent.remember(current, event.text);
    notifyVoiceSessionEnded(current, event.reason, event.text, event.error, event.clip);
    scheduleIdleShutdown();
  };

  /** Record mode: the helper handed over the recording; the engine turns it into text. */
  const transcribeRecording = createRecordTranscription({ options, getSession, endSession });

  // ── Conversation and wake word (specs/voice-conversation.md) ──
  const conversationRuntimeContext: ConversationRuntimeContext = {
    getSession: () => getSession(),
    endSilently: (current) => {
      setSession(null);
      scheduleIdleShutdown();
      void getHelper()
        .request("cancel", { session: current.id })
        .catch(() => undefined);
    },
    endWithError: (current, code, message) => {
      endSession(current, { reason: "error", text: "", error: { code, message } });
      void getHelper()
        .request("cancel", { session: current.id })
        .catch(() => undefined);
    },
    request: (method, params, timeoutMs) => getHelper().request(method, params, { timeoutMs }),
    transcribe: options.transcribe,
    testTranscripts,
    now,
    logger: options.logger,
  };
  const conversation = createConversationRuntime(conversationRuntimeContext);

  const handleEvent = (event: VoiceHelperEvent): void => {
    const current = getSession();
    // Events of a session that was superseded, cancelled or never ours are dropped.
    if (!current || event.session !== current.id) return;
    if (event.event === "level") {
      conversation.handleLevel(current, event.db);
      return;
    }
    if (event.event === "activity") {
      conversation.handleActivity(current, event.speaking, event.atMs);
      return;
    }
    if (event.event === "audio") {
      conversation.handleAudio(current, decodeRecording(event.pcm));
      return;
    }
    if (event.event === "transcript") {
      if (current.mode === "record") return;
      if (current.mode === "wake" || current.mode === "conversation") {
        conversation.handleTranscript(current, event.text);
        return;
      }
      const text = cleanedText(current, event.text);
      current.owner.send({
        sessionId: current.id,
        type: "transcript",
        text,
        final: event.final,
        ...(event.words?.length ? { words: mapVoiceWordTimestamps(text, event.words) } : {}),
      });
      return;
    }
    if (current.mode === "record" && (event.reason === "stopped" || event.reason === "timeLimit" || event.reason === "endOfAudio")) {
      if (event.audio) {
        transcribeRecording(current, event.audio, event.reason);
      } else {
        endSession(current, {
          reason: "error",
          text: "",
          error: { code: "transcription_failed", message: "No audio was recorded." },
        });
      }
      return;
    }
    endSession(current, {
      reason: event.reason,
      text: cleanedText(current, event.text),
      ...(event.error ? { error: event.error } : {}),
    });
  };

  const handleExit = (): void => {
    const current = getSession();
    if (!current) return;
    endSession(current, {
      reason: "error",
      text: "",
      error: { code: "helper_unavailable", message: "The voice helper stopped unexpectedly." },
    });
  };

  const getHelper = (): VoiceHelperClient => {
    helper ??= options.createHelper({ onEvent: handleEvent, onExit: handleExit });
    return helper;
  };

  function scheduleIdleShutdown(): void {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!getSession() && helper?.isRunning()) void helper.terminate("helper_unavailable", "Stopped while idle.");
    }, options.idleShutdownMs ?? 3 * 60_000);
    idleTimer.unref?.();
  }

  const statusQueries = createVoiceStatusQueries({
    options,
    unsupportedReason: () => voiceControllerUnsupportedReason(options),
    getHelper: () => getHelper(),
    scheduleIdleShutdown: () => scheduleIdleShutdown(),
  });

  /** An explicit start supersedes the running session; the wake listener just ends. */
  async function releaseForExplicitStart(): Promise<void> {
    const previous = getSession();
    if (!previous) return;
    previous.abort?.abort();
    endSession(previous, { reason: "superseded", text: "" });
    await getHelper()
      .request("cancel", { session: previous.id })
      .catch(() => undefined);
  }

  type StartOutcome = { ok: true; session: Session; resolvedLanguage: string } | { ok: false; code: string; message: string };

  /** Sends `start` for a new session and makes it the current one; shared by every session kind. */
  async function beginSession(
    owner: VoiceSessionOwner,
    mode: Session["mode"],
    preferences: VoiceSessionPreferences,
    extra: Record<string, unknown>,
    fields: Partial<Session> = {},
  ): Promise<StartOutcome> {
    const id = (options.createSessionId ?? randomUUID)();
    const current: Session = {
      id, owner, mode, state: "starting", startedAt: now(),
      // The wake word matches the raw text; dictation and conversation text is cleaned.
      removeFillerWords: mode !== "wake" && preferences.removeFillerWords !== false,
      ...fields,
    };
    setSession(current);
    if (idleTimer) clearTimeout(idleTimer);
    try {
      const result = voiceHelperStartResultSchema.parse(
        await getHelper().request(
          "start",
          {
            session: current.id,
            language: preferences.language,
            punctuation: preferences.punctuation,
            ...sessionInputParams(preferences, options.testAudioFile),
            ...extra,
            ...(options.testAudioFile ? { audioFile: options.testAudioFile } : {}),
          },
          { timeoutMs: START_TIMEOUT_MS },
        ),
      );
      if (getSession() !== current) {
        return { ok: false, code: "superseded", message: "Another voice session started." };
      }
      current.state = "active";
      current.language = result.resolvedLanguage;
      current.voiceProcessingActive = result.voiceProcessing;
      const window = owner === WAKE_OWNER ? "" : ` for window ${owner.id}`;
      options.logger.info(`[voice] ${mode} session ${current.id} started${window}${describeInput(result.input)}`);
      return { ok: true, session: current, resolvedLanguage: result.resolvedLanguage };
    } catch (error) {
      if (getSession() === current) {
        setSession(null);
        scheduleIdleShutdown();
      }
      return failure(error);
    }
  }

  function testMicrophoneRefusal(): { ok: false; code: string; message: string } | null {
    if (!options.testAudioFile && options.testMicrophone) {
      return { ok: false, code: "microphone_permission_missing", message: "Orvlet does not have microphone access." };
    }
    return null;
  }

  /** Dictation, or a voice profile clip (record mode, kept, never transcribed; specs/local-speech-routes.md). */
  async function start(owner: VoiceSessionOwner, purpose: DictationPurpose = "dictation"): Promise<VoiceStartResult> {
    if (voiceControllerUnsupportedReason(options)) return { ok: false, code: "not_supported", message: "Voice input is not available here." };
    if (purpose === "profileClip" && !options.saveProfileClip) return { ok: false, code: "not_supported", message: "Voice profiles are not available in this build." };
    return explicitStart(async (): Promise<VoiceStartResult> => {
      await releaseForExplicitStart();
      const refused = testMicrophoneRefusal();
      if (refused) return refused;
      const plan = dictationPlan(await options.readPreferences(), options, purpose);
      if (!plan.ok) return plan;
      const outcome = await beginSession(owner, plan.mode, plan.preferences, plan.mode === "record" ? { mode: "record" } : {}, plan.fields);
      if (!outcome.ok) {
        return outcome.code === "superseded" ? { ...outcome, message: purpose === "dictation" ? "Another dictation started." : "Another voice session started." } : outcome;
      }
      return { ok: true, sessionId: outcome.session.id, resolvedLanguage: outcome.resolvedLanguage };
    });
  }

  async function startConversation(owner: VoiceSessionOwner): Promise<VoiceConversationStartResult> {
    if (voiceControllerUnsupportedReason(options)) return { ok: false, code: "not_supported", message: "Voice input is not available here." };
    return explicitStart(async (): Promise<VoiceConversationStartResult> => {
      await releaseForExplicitStart();
      const refused = testMicrophoneRefusal();
      if (refused) return refused;
      const preferences = await options.readPreferences();
      // Local Whisper streams PCM to the engine, whose Silero VAD and Whisper make the turns
      // (specs/voice-silero-whisper-v153-row1124.md); scripted test transcripts keep the recorder.
      const streams = !testTranscripts && preferences.engine === "localWhisper";
      // The Orvlet Engine transcribes each recorded utterance; otherwise the helper recognizes live.
      const recognizes = !testTranscripts && preferences.engine !== "orvletEngine" && !streams;
      const missing = streams ? localWhisperRefusal(preferences, options, true) : null;
      if (missing) return missing;
      if (!streams && !recognizes && !testTranscripts && !options.transcribe) {
        return { ok: false, code: "not_supported", message: "The Orvlet Engine is not available in this build." };
      }
      const outcome = await beginSession(
        owner,
        "conversation",
        preferences,
        { mode: "conversation", recognize: recognizes, ...(streams ? { stream: true } : {}) },
        streams ? { recognizes: false, pendingAudio: [] } : { vad: createVoiceActivityDetector(), recognizes },
      );
      if (!outcome.ok) return outcome;
      if (streams && options.openRealtimeTranscription) {
        const current = outcome.session;
        const failed = await attachLocalWhisperRealtime({
          current, preferences, conversation, open: options.openRealtimeTranscription,
          isCurrent: () => getSession() === current,
          fail: (message) => conversationRuntimeContext.endWithError(current, "transcription_failed", message),
        });
        if (failed) return failed;
      }
      return {
        ok: true,
        sessionId: outcome.session.id,
        resolvedLanguage: outcome.resolvedLanguage,
        liveTranscripts: recognizes,
        hearing: conversationHearing({ testTranscripts: Boolean(testTranscripts), streams, recognizes, preferences }),
        input: options.testAudioFile ? "testAudio" : "microphone",
        ...(outcome.session.voiceProcessingActive !== undefined ? { voiceProcessingActive: outcome.session.voiceProcessingActive } : {}),
        ...(!options.testAudioFile && preferences.voiceProcessing && outcome.session.voiceProcessingActive === false
          ? { voiceProcessingFallback: true }
          : {}),
      };
    });
  }

  async function startWakeListening(handlers: { onDetected(): void; onEnded(error: boolean): void }): Promise<boolean> {
    if (voiceControllerUnsupportedReason(options) || getSession() || explicitStarts > 0) return false;
    if (testMicrophoneRefusal()) return false;
    const preferences = await options.readPreferences();
    if (getSession() || explicitStarts > 0) return false;
    // The wake word hears with the chosen transcription engine (scripted transcripts in test mode).
    const plan = wakeSessionPlan(preferences, { engineAvailable: Boolean(options.transcribe), scripted: Boolean(testTranscripts) });
    const outcome = plan.ok
      ? await beginSession(WAKE_OWNER, "wake", preferences, { mode: "conversation", recognize: plan.recognizes }, {
          vad: createVoiceActivityDetector(), recognizes: plan.recognizes, wake: handlers, ...plan.fields,
        })
      : plan;
    if (!outcome.ok) {
      options.logger.warn(`[voice] wake word listener did not start: ${outcome.code}`);
      return false;
    }
    return true;
  }

  async function finishCommand(
    owner: VoiceSessionOwner,
    sessionId: string,
    method: "stop" | "cancel",
  ): Promise<VoiceCommandResult> {
    const current = getSession();
    if (!current || current.id !== sessionId || current.owner.id !== owner.id || current.mode === "wake") {
      return { ok: false, code: "no_session", message: "That dictation session is not running." };
    }
    if (current.state === "transcribing") {
      if (method === "stop") {
        await current.transcription;
        return { ok: true };
      }
      // Cancel while the engine transcribes: the recording is dropped and nothing is inserted.
      current.abort?.abort();
      endSession(current, { reason: "cancelled", text: "" });
      return { ok: true };
    }
    if (current.state === "stopping") return { ok: true };
    current.state = "stopping";
    // Local Whisper: the utterance being spoken finishes and is delivered before the session ends.
    if (current.mode === "conversation") await finishLocalWhisperTurn(current);
    // A conversation has nothing else pending to deliver: stopping it is cancelling it.
    const helperMethod = current.mode === "conversation" ? "cancel" : method;
    try {
      await getHelper().request(helperMethod, { session: sessionId }, { timeoutMs: STOP_TIMEOUT_MS });
      // Record mode: the helper's `ended` (already handled) started the engine transcription.
      if (current.transcription) await current.transcription;
      // The helper emits `ended` before it answers; this covers a helper that did not.
      endSession(current, { reason: helperMethod === "stop" ? "stopped" : "cancelled", text: "" });
      return { ok: true };
    } catch (error) {
      const result = failure(error);
      endSession(current, { reason: "error", text: "", error: { code: result.code, message: result.message } });
      return result;
    }
  }

  return {
    ...statusQueries,
    recentDictations: () => recent.list(),
    clearRecentDictations: () => recent.clear(),
    start: (owner) => start(owner),
    startProfileRecording: (owner) => start(owner, "profileClip"),
    startConversation,
    ownsActiveConversation: (ownerId, sessionId) => isActiveConversationOwner(getSession(), ownerId, sessionId),
    stop: (owner, sessionId) => finishCommand(owner, sessionId, "stop"),
    cancel: (owner, sessionId) => finishCommand(owner, sessionId, "cancel"),
    startWakeListening,
    async stopWakeListening() {
      const current = getSession();
      if (!current || current.mode !== "wake") return;
      setSession(null);
      scheduleIdleShutdown();
      await getHelper()
        .request("cancel", { session: current.id })
        .catch(() => undefined);
    },
    micPurpose: () => purposeOf(getSession()),
    ownerGone(ownerId) {
      const current = getSession();
      if (!current || current.owner.id !== ownerId) return;
      current.abort?.abort();
      setSession(null);
      scheduleIdleShutdown();
      void getHelper()
        .request("cancel", { session: current.id })
        .catch(() => undefined);
    },
    async dispose() {
      if (idleTimer) clearTimeout(idleTimer);
      getSession()?.abort?.abort();
      setSession(null);
      await helper?.terminate("helper_unavailable", "Orvlet is quitting.");
    },
  };
}

export { resolveVoiceTestMode } from "./voiceTestMode.js";
