/* oxlint-disable eslint(max-lines) -- The voice-mode hook owns capture events, turn taking, the reply tracker, speech, approvals and avatar feed for one pane in one closure. */
/**
 * Voice conversation mode for one task pane (specs/voice-conversation.md). Drives the pure state
 * machine, talks to Main through IPlatformService (the microphone lives in Main's helper), sends
 * utterances through the pane's normal send path, speaks the reply sentence by sentence, answers
 * approvals by voice only where allowed, and stops the reply on barge-in.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { VoiceConversationEvent } from "@orvlet/shared";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { resolveDictationReadiness } from "@/lib/dictationState.js";
import { resolveVoiceApprovalTarget } from "@/lib/voiceApproval.js";
import { createVoiceCallGate, globalVoiceGateTimers, normalizeVoiceRequest } from "@/lib/voiceCallGate.js";
import { parseVoiceTaskCommand, speakVoiceTaskCommand, type VoiceTaskCommand } from "@/lib/voiceTaskCommands.js";
import {
  BARGE_IN_ACTIVITY_MS,
  decideBargeIn,
  decideUtterance,
  describeVoiceReadinessProblem,
  describeVoiceRoute,
  INITIAL_VOICE_CONVERSATION_STATE,
  isVoiceConversationActive,
  voiceConversationReducer,
  type VoiceConversationAction,
  type VoiceConversationState,
} from "@/lib/voiceConversationState.js";
import { registerVoiceMode } from "@/lib/voiceModeRegistry.js";
import { useVoiceBackgroundJobAnnouncer, type VoiceBackgroundJobAnnouncer } from "@/v4/voice/useVoiceBackgroundJobs.js";
import { createVoiceSpeaker, type VoiceSpeaker } from "@/lib/voiceSpeaker.js";
import { measureFirstAudio, type VoiceFirstAudio } from "./voiceFirstAudio.js";
import { createSpeechChunker, type SpeechChunker } from "@/lib/voiceSpeechChunker.js";
import { KOKORO_ESPEAK_NOTICE, speechRenderer, type SpeechRendererRoute } from "@/v4/engineSpeechSelection.js";
import { createVoiceAvatarFeed, type VoiceAvatarFeed, type VoiceAvatarSource } from "@/lib/voiceAvatarSource.js";
import { createVoiceModeSpeechBackend } from "@/v4/voice/voiceModeSpeechBackend.js";
import { logger } from "@/logger.js";
import type { VoiceCameraFrame } from "@/lib/voiceCameraFrameBufferV153Row1216.js";
import {
  useVoiceCameraContext,
  type VoiceCameraContextApi,
} from "@/v4/voice/useVoiceCameraContextV153Row1216.js";

export interface VoiceConversationApi {
  state: VoiceConversationState;
  /** This platform and pane can run voice mode. */
  available: boolean;
  /** No voice to speak replies with: they are shown only. */
  silentReplies: boolean;
  /** What captures, hears, answers and speaks in this attempt (the panel's route line), or null. */
  route: string | null;
  /** Measured time to first audio of the latest spoken reply, or null. */
  firstAudio: VoiceFirstAudio | null;
  /** Background-job announcements spoken in this attempt (the last three), with their transcript rows. */
  jobNotes: VoiceBackgroundJobAnnouncer["notes"];
  start(): void;
  stop(): void;
  toggle(): void;
  dismiss(): void;
  /** Opt-in camera context for spoken requests (specs/voice-camera-context-v153-row-1216.md). */
  camera: VoiceCameraContextApi;
  /** What the voice avatar shows (specs/voice-avatar.md); fed by the reply speech queue. */
  avatar: VoiceAvatarSource;
}

export type { VoiceFirstAudio };

interface ReplyTracker {
  /** Assistant rows after this id are the reply; null when no reply is expected. */
  baseline: number | null;
  rows: Map<number, { chunker: SpeechChunker; done: boolean }>;
  /** The reply finished (the turn settled and every row was chunked). */
  complete: boolean;
  /** When the utterance was sent, when the first reply words arrived, and whether audio already started for this reply. */
  sentAt?: number;
  firstTextAt?: number;
  firstAudioAt?: number;
}


const EMPTY_TRACKER = (): ReplyTracker => ({ baseline: null, rows: new Map(), complete: true });

function turnSettled(snapshot: ConversationSnapshot): boolean {
  const phase = snapshot.control.phase;
  return !snapshot.control.canStop && phase !== "running" && phase !== "prewarming";
}

function latestRowId(snapshot: ConversationSnapshot | null): number {
  let latest = 0;
  for (const row of snapshot?.rows.window ?? []) latest = Math.max(latest, row.rowId);
  return latest;
}

export function useVoiceConversation(options: {
  sessionId: string | null;
  focused: boolean;
  snapshot: ConversationSnapshot | null;
  /**
   * Sends text as a message of this task, exactly like the composer. True when it was sent.
   * `cameraFrames` are the recent in-memory camera samples of this voice session (at most three),
   * empty while the camera is off.
   */
  send(text: string, voiceSessionId: string, cameraFrames: readonly VoiceCameraFrame[]): Promise<boolean>;
  /** Answers a pending request with one of its option ids. True when it was accepted. */
  resolveInteraction(interactionId: string, optionId: string): Promise<boolean>;
  /** The pane's Stop (only when the task can stop). */
  stopTurn(): void;
  /**
   * Carries out "start a new task", "what's the status of the X task" and "tell the X task to ..."
   * (ledger row 1891). Absent: those sentences are ordinary messages to the open task.
   */
  runTaskCommand?(command: VoiceTaskCommand): Promise<{ spoken: string; ok: boolean }>;
}): VoiceConversationApi {
  const { sessionId, focused, snapshot } = options;
  const platform = useOptionalPlatform();
  const settings = useOptionalSettingsSnapshot();
  const { locale } = useOrvletIntl();
  const available = Boolean(sessionId && platform?.startVoiceConversation && platform.onVoiceConversationEvent);
  const [state, setState] = useState<VoiceConversationState>(INITIAL_VOICE_CONVERSATION_STATE);
  // How this attempt speaks replies (null until a speaker was created); "none" means silent replies.
  const [speechRoute, setSpeechRoute] = useState<SpeechRendererRoute | "systemVoice" | "none" | null>(null);
  const stateRef = useRef(state);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const speakerRef = useRef<VoiceSpeaker | null>(null);
  const [avatar] = useState<VoiceAvatarFeed>(createVoiceAvatarFeed);
  const trackerRef = useRef<ReplyTracker>(EMPTY_TRACKER());
  const [firstAudio, setFirstAudio] = useState<VoiceFirstAudio | null>(null);
  const announcedRef = useRef(new Set<string>());
  const earlyEventsRef = useRef<VoiceConversationEvent[]>([]);
  const bargeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attemptRef = useRef(0);
  /** Row 1970: the gate that admits a production early launch from a quiet partial transcript. */
  const gateRef = useRef(createVoiceCallGate({ timers: globalVoiceGateTimers }));
  /** Early task-command launches offered in this utterance; keyed by normalized basis text. */
  const earlyOfferedRef = useRef(new Set<string>());
  /** The one early launch the gate ran for the current utterance, if any. */
  const earlyRanRef = useRef<{ id: string; basis: string; sessionId: string; attempt: number } | null>(null);
  const earlyStaleRef = useRef(false);
  // Camera context: off for every new conversation; only the Use camera action starts it.
  const camera = useVoiceCameraContext({
    sessionId: state.sessionId,
    taskSessionId: sessionId,
    voiceActive: isVoiceConversationActive(state),
    platform: platform ?? undefined,
  });
  const cameraRef = useRef(camera);
  cameraRef.current = camera;

  const dispatch = useCallback((action: VoiceConversationAction): VoiceConversationState => {
    const next = voiceConversationReducer(stateRef.current, action);
    if (next !== stateRef.current) {
      stateRef.current = next;
      setState(next);
    }
    return next;
  }, []);

  const say = useCallback((text: string) => {
    speakerRef.current?.enqueue(text);
  }, []);

  const { announce: announceBackgroundJobs, reset: resetBackgroundJobs, notes: jobNotes } = useVoiceBackgroundJobAnnouncer(say);

  const releaseSpeech = useCallback(() => {
    speakerRef.current?.stop();
    speakerRef.current = null;
    trackerRef.current = EMPTY_TRACKER();
    announcedRef.current.clear();
    resetBackgroundJobs();
    if (bargeTimerRef.current) clearTimeout(bargeTimerRef.current);
    bargeTimerRef.current = null;
  }, [resetBackgroundJobs]);

  const stop = useCallback(() => {
    attemptRef.current += 1;
    earlyEventsRef.current = [];
    gateRef.current.cancelAll();
    earlyOfferedRef.current.clear();
    earlyRanRef.current = null;
    earlyStaleRef.current = false;
    const current = stateRef.current;
    if (current.sessionId && platform?.stopVoiceConversation) {
      void platform.stopVoiceConversation(current.sessionId).catch(() => undefined);
    }
    releaseSpeech();
    dispatch({ type: "stop" });
  }, [dispatch, platform, releaseSpeech]);

  /** The user talked over the reply: stop speaking, drop the rest of the reply, stop the turn. */
  const bargeIn = useCallback(() => {
    speakerRef.current?.stop();
    trackerRef.current = EMPTY_TRACKER();
    dispatch({ type: "bargeIn", at: Date.now() });
    const current = snapshotRef.current;
    if (current?.control.canStop) optionsRef.current.stopTurn();
    logger.info("[voice-mode] barge-in");
  }, [dispatch]);

  const checkBargeIn = useCallback(() => {
    if (decideBargeIn(stateRef.current, Date.now())) bargeIn();
  }, [bargeIn]);

  const createSpeaker = useCallback((): VoiceSpeaker | null => {
    // The same voice choice as Read aloud (specs/neural-voice-synthesis.md).
    // Kokoro and voice profiles run through `orvlet speech` (specs/local-speech-routes.md, "Desktop");
    // the avatar follows whichever voice speaks (specs/voice-avatar.md).
    const renderer = speechRenderer(platform, settingsRef.current, {
      onEspeakFallbackMissing: () => dispatch({ type: "notice", message: KOKORO_ESPEAK_NOTICE }),
    });
    const { backend, route } = createVoiceModeSpeechBackend({ renderer, locale: locale ?? "en-US", avatar });
    setSpeechRoute(route);
    if (!backend) return null;
    return createVoiceSpeaker({
      backend,
      onStart: (text) => {
        const now = Date.now();
        const measured = measureFirstAudio(trackerRef.current, snapshotRef.current?.rows.window ?? [], now, text);
        if (measured) {
          setFirstAudio(measured);
          logger.info("[voice-mode] first audio", { ...measured, text: undefined });
        }
        dispatch({ type: "speechStarted", at: now, text });
      },
      onIdle: () => {
        avatar.idle();
        const tracker = trackerRef.current;
        dispatch({ type: "speechIdle", at: Date.now(), replyDone: tracker.baseline === null || tracker.complete });
      },
      onError: (message) => toast(`Voice mode could not speak: ${message}`, { variant: "warning" }),
    });
  }, [avatar, dispatch, locale, platform]);

  const offerEarlyTaskCommand = useCallback((text: string, sessionId: string) => {
    // Row 1970: a reversible task command may run from a quiet partial; read-only status stays on the
    // final utterance path and irreversible actions never come through here. Echo while the reply is
    // spoken is never a launch basis.
    if (!optionsRef.current.runTaskCommand || stateRef.current.approvalPending) return;
    if (stateRef.current.phase === "speaking") return;
    if (earlyRanRef.current) return;
    const command = parseVoiceTaskCommand(text);
    if (!command || command.kind === "status") return;
    const basis = normalizeVoiceRequest(text);
    if (!basis || earlyOfferedRef.current.has(basis)) return;
    earlyOfferedRef.current.add(basis);
    const attempt = attemptRef.current;
    gateRef.current.submit({
      id: `task-command:${basis}`,
      risk: "reversible",
      basis: text,
      final: false,
      run: () => {
        earlyRanRef.current = { id: `task-command:${basis}`, basis, sessionId, attempt };
        void speakVoiceTaskCommand(
          optionsRef.current.runTaskCommand,
          command,
          () => attempt === attemptRef.current && stateRef.current.sessionId === sessionId,
          say,
        );
      },
      onStale: () => {
        earlyStaleRef.current = true;
      },
    });
  }, [say]);

  const handleUtterance = useCallback(
    async (event: Extract<VoiceConversationEvent, { type: "utterance" }>) => {
      const current = stateRef.current;
      const attempt = attemptRef.current;
      const snap = snapshotRef.current;
      const pending = snap?.pendingInteractions ?? [];
      const target =
        pending.length > 0 && sessionId
          ? resolveVoiceApprovalTarget({
              enabled: settingsRef.current?.voiceConversationApprovals === true,
              sessionId,
              interaction: pending[0]!,
            })
          : null;
      const decision = decideUtterance(current, event, { pendingRequest: pending.length > 0, voiceMayAnswer: target !== null, taskCommands: optionsRef.current.runTaskCommand !== undefined });
      gateRef.current.onFinal(event.text);
      const finalizeCaption = (text: string) =>
        dispatch({ type: "utteranceFinalized", text, startedAt: event.startedAt, endedAt: event.endedAt });
      // Row 1970: a reversible command the gate already ran from a quiet partial must not run again,
      // and a changed final is reported instead of repeating the action.
      const early = earlyRanRef.current;
      earlyRanRef.current = null;
      const stale = earlyStaleRef.current;
      earlyStaleRef.current = false;
      earlyOfferedRef.current.clear();
      if (early && early.sessionId === event.sessionId && early.attempt === attempt) {
        finalizeCaption(event.text.trim());
        const finalText = normalizeVoiceRequest(event.text);
        if (!stale && finalText === early.basis) return;
        dispatch({ type: "notice", message: "The transcript changed after that command ran. Tell me again if you want something different." });
        say("That changed after I acted on it.");
        return;
      }
      switch (decision.kind) {
        case "ignore":
          dispatch({ type: "utteranceHandled" });
          return;
        case "answerOnScreen": {
          finalizeCaption(event.text.trim());
          const id = pending[0]?.interactionId ?? "";
          if (!announcedRef.current.has(`screen:${id}`)) {
            announcedRef.current.add(`screen:${id}`);
            say("Please answer it on screen.");
          }
          return;
        }
        case "answer": {
          finalizeCaption(event.text.trim());
          if (!target) return;
          const optionId = decision.command === "approve" ? target.approveOptionId : target.denyOptionId;
          const accepted = await optionsRef.current.resolveInteraction(target.interactionId, optionId);
          if (attempt !== attemptRef.current || stateRef.current.sessionId !== event.sessionId) return;
          say(accepted ? (decision.command === "approve" ? "Approved." : "Denied.") : "That request was already answered.");
          return;
        }
        case "taskCommand":
          finalizeCaption(event.text.trim());
          await speakVoiceTaskCommand(optionsRef.current.runTaskCommand, decision.command, () => attempt === attemptRef.current && stateRef.current.sessionId === event.sessionId, say);
          return;
        case "send": {
          const tracker: ReplyTracker = { baseline: latestRowId(snapshotRef.current), rows: new Map(), complete: false, sentAt: Date.now() };
          trackerRef.current = tracker;
          setFirstAudio(null);
          finalizeCaption(decision.text);
          dispatch({ type: "sent" });
          let sent = false;
          try {
            sent = await optionsRef.current.send(decision.text, event.sessionId, cameraRef.current.readFrames());
          } catch (error) {
            logger.warn(`[voice-mode] send failed: ${error instanceof Error ? error.message : String(error)}`);
          }
          if (!sent && trackerRef.current === tracker) {
            trackerRef.current = EMPTY_TRACKER();
            dispatch({ type: "replyDone" });
            dispatch({ type: "notice", message: "That message could not be sent." });
            say("I couldn't send that.");
          }
          return;
        }
      }
    },
    [dispatch, say, sessionId],
  );

  const handleEvent = useCallback(
    (event: VoiceConversationEvent) => {
      switch (event.type) {
        case "activity":
          dispatch({ type: "activity", speaking: event.speaking, at: event.at });
          if (bargeTimerRef.current) clearTimeout(bargeTimerRef.current);
          bargeTimerRef.current = null;
          if (event.speaking && stateRef.current.phase === "speaking") {
            checkBargeIn();
            if (!stateRef.current.liveTranscripts) {
              bargeTimerRef.current = setTimeout(checkBargeIn, BARGE_IN_ACTIVITY_MS + 20);
            }
          }
          return;
        case "transcript":
          dispatch({ type: "transcript", text: event.text });
          gateRef.current.onPartial(event.text); checkBargeIn();
          offerEarlyTaskCommand(event.text, event.sessionId);
          return;
        case "utterance":
          void handleUtterance(event);
          return;
        case "notice":
          dispatch({ type: "notice", message: event.message });
          return;
        case "ended": {
          attemptRef.current += 1;
          gateRef.current.cancelAll();
          earlyOfferedRef.current.clear();
          earlyRanRef.current = null;
          earlyStaleRef.current = false;
          releaseSpeech();
          const message = event.reason === "error" ? (event.error?.message ?? "Voice mode stopped.") : undefined;
          dispatch({ type: "ended", ...(message ? { message } : {}) });
          if (event.reason === "superseded") toast("Voice mode ended because dictation started.");
          return;
        }
      }
    },
    [checkBargeIn, dispatch, handleUtterance, offerEarlyTaskCommand, releaseSpeech],
  );

  useEffect(() => {
    if (!platform?.onVoiceConversationEvent) return;
    let disposed = false;
    const unsubscribe = platform.onVoiceConversationEvent((event) => {
      if (disposed) return;
      const current = stateRef.current;
      if (current.phase === "starting" && !current.sessionId) {
        // Main may send the first events before the start call resolves here.
        if (earlyEventsRef.current.length < 50) earlyEventsRef.current.push(event);
        return;
      }
      if (!current.sessionId || event.sessionId !== current.sessionId) return;
      handleEvent(event);
    });
    return () => { disposed = true; unsubscribe(); };
  }, [handleEvent, platform]);

  const start = useCallback(() => {
    if (!available || !platform?.startVoiceConversation || !platform.getVoiceStatus) {
      if (!sessionId) toast("Send a first message, then start voice mode.");
      return;
    }
    if (isVoiceConversationActive(stateRef.current)) return;
    const attempt = ++attemptRef.current;
    const isCurrent = () => attempt === attemptRef.current && stateRef.current.phase === "starting";
    dispatch({ type: "start" });
    earlyEventsRef.current = [];
    void (async () => {
      try {
        let readiness = resolveDictationReadiness(await platform.getVoiceStatus!());
        if (!isCurrent()) return;
        if (readiness.kind === "requestPermission" && platform.requestVoicePermission) {
          // Starting voice mode is the user's explicit action: the macOS prompt may show here.
          readiness = resolveDictationReadiness(await platform.requestVoicePermission(readiness.permission));
        }
        if (!isCurrent()) return;
        if (readiness.kind !== "ready") {
          dispatch({ type: "startFailed", message: describeVoiceReadinessProblem(readiness) });
          return;
        }
        const result = await platform.startVoiceConversation!();
        if (!isCurrent()) {
          if (result.ok) void platform.stopVoiceConversation?.(result.sessionId).catch(() => undefined);
          return;
        }
        if (!result.ok) {
          dispatch({ type: "startFailed", message: result.message });
          return;
        }
        speakerRef.current = createSpeaker();
        trackerRef.current = EMPTY_TRACKER();
        const { sessionId: started, liveTranscripts, hearing, input, voiceProcessingActive, voiceProcessingFallback } = result;
        dispatch({ type: "started", sessionId: started, liveTranscripts, hearing, input, voiceProcessingActive, voiceProcessingFallback });
        const early = earlyEventsRef.current.filter((event) => event.sessionId === result.sessionId);
        earlyEventsRef.current = [];
        for (const event of early) handleEvent(event);
        logger.info("[voice-mode] started");
      } catch (error) {
        if (isCurrent()) dispatch({ type: "startFailed", message: error instanceof Error ? error.message : String(error) });
      }
    })();
  }, [available, createSpeaker, dispatch, handleEvent, platform, sessionId]);

  const toggle = useCallback(() => {
    if (isVoiceConversationActive(stateRef.current)) stop();
    else start();
  }, [start, stop]);

  const dismiss = useCallback(() => dispatch({ type: "dismiss" }), [dispatch]);

  // Speak the reply as it streams; return to listening when the turn settled and speech drained.
  useEffect(() => {
    const current = stateRef.current;
    if (!snapshot || !isVoiceConversationActive(current)) return;
    const pending = snapshot.pendingInteractions;
    const answerableByVoice = (interaction: (typeof pending)[number]) =>
      sessionId !== null &&
      resolveVoiceApprovalTarget({
        enabled: settingsRef.current?.voiceConversationApprovals === true,
        sessionId,
        interaction,
      }) !== null;
    // Voice answers the first pending request (handleUtterance), so the panel's hint follows it.
    dispatch({ type: "approval", pending: pending.length > 0, byVoice: pending.length > 0 && answerableByVoice(pending[0]!) });
    for (const interaction of pending) {
      if (announcedRef.current.has(interaction.interactionId)) continue;
      announcedRef.current.add(interaction.interactionId);
      say(answerableByVoice(interaction) ? "Approval needed. Say approve or deny." : "Approval needed. Please answer it on screen.");
    }
    // Background jobs keep running while the conversation continues; their progress and
    // completion are spoken once each (specs/voice-conversation.md, "Background jobs").
    announceBackgroundJobs(snapshot.backgroundWorks);
    const tracker = trackerRef.current;
    if (tracker.baseline === null) return;
    const rows = snapshot.rows.window
      .filter((row) => row.kind === "assistantText" && row.rowId > (tracker.baseline ?? Infinity))
      .sort((left, right) => left.rowId - right.rowId);
    let allDone = true;
    for (const row of rows) {
      if (row.kind !== "assistantText") continue;
      let entry = tracker.rows.get(row.rowId);
      if (!entry) {
        entry = { chunker: createSpeechChunker({ clauses: true }), done: false };
        tracker.rows.set(row.rowId, entry);
      }
      if (entry.done) continue;
      if (tracker.firstTextAt === undefined && row.text.trim()) tracker.firstTextAt = Date.now();
      const sentences = entry.chunker.push(row.text);
      if (row.state !== "streaming") {
        sentences.push(...entry.chunker.flush());
        entry.done = true;
      } else {
        allDone = false;
      }
      for (const sentence of sentences) say(sentence);
    }
    if (allDone && turnSettled(snapshot) && pending.length === 0) {
      tracker.complete = true;
      tracker.baseline = null;
      if (!speakerRef.current || speakerRef.current.idle) dispatch({ type: "replyDone" });
    }
  }, [announceBackgroundJobs, dispatch, say, sessionId, snapshot]);

  // The task changed or the pane closed: voice mode ends with it.
  useEffect(() => {
    return () => {
      if (isVoiceConversationActive(stateRef.current)) stop();
    };
  }, [sessionId, stop]);

  // The composer button and the wake word reach this pane through the registry.
  const registrationRef = useRef<ReturnType<typeof registerVoiceMode> | null>(null);
  useEffect(() => {
    if (!available || !sessionId) return;
    const registration = registerVoiceMode({ sessionId, phase: stateRef.current.phase, focused, toggle, start });
    registrationRef.current = registration;
    return () => {
      registration.unregister();
      registrationRef.current = null;
    };
  }, [available, focused, sessionId, start, toggle]);
  useEffect(() => {
    if (!sessionId) return;
    registrationRef.current?.update({ sessionId, phase: state.phase, focused, toggle, start });
  }, [focused, sessionId, start, state.phase, toggle]);

  const route = describeVoiceRoute(state, { replyModel: snapshot?.config.model?.trim() || null, speech: speechRoute ?? "none" });
  return { state, available, silentReplies: speechRoute === "none", route, firstAudio, jobNotes, start, stop, toggle, dismiss, camera, avatar };
}
