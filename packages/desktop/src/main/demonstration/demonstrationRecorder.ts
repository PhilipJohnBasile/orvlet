/**
 * Demonstration recorder (specs/demonstration-skill-recorder.md). Main owns accepted screen steps,
 * manual actions and narration until Stop. The native helper only provides a bounded, ephemeral
 * queue of input metadata while the user explicitly records.
 */
import {
  DEMONSTRATION_MAX_ACTIONS,
  DEMONSTRATION_MAX_DURATION_MS,
  DEMONSTRATION_MAX_NOTES,
  DEMONSTRATION_MAX_STEPS,
  DEMONSTRATION_STEP_TEXT_MAX_CHARS,
  isDemonstrationScreenshotAllowed,
  type DemonstrationStartOptions,
  parseDemonstrationActionBatch,
  type DemonstrationAction,
  type DemonstrationRecording,
  type DemonstrationStartResult,
  type DemonstrationStatus,
  type DemonstrationStep,
} from "@orvlet/shared/demonstration";
import { chronicleSkipReason, prepareChronicleText, redactChronicleText, type ChronicleWindowPolicy } from "@orvlet/shared/chronicle";
import type { ChronicleCapture } from "../chronicle/chronicleService.js";

export const DEMONSTRATION_INTERVAL_MS = 3_000;
/** New lines needed in the same window before its text becomes a new step. */
const MIN_NEW_LINES = 3;

/** Computer Use's protected targets are excluded before the helper queues any manual event. */
const PROTECTED_BUNDLE_IDS = new Set([
  "com.apple.keychainaccess",
  "com.apple.securityagent",
  "com.apple.loginwindow",
  "com.apple.passwords",
  "com.apple.screentimeagent",
  "com.1password.1password",
  "com.agilebits.onepassword7",
  "com.bitwarden.desktop",
]);

export interface DemonstrationRecorderOptions {
  capture(): Promise<ChronicleCapture>;
  recognizeText(image: { mimeType: string; data: string }): Promise<string>;
  startActionCapture(): Promise<void>;
  drainActionCapture(): Promise<unknown>;
  stopActionCapture(): Promise<unknown>;
  discardActionCapture(): Promise<void>;
  /** Chronicle's Never record list and browser rule, read at each capture. */
  windowPolicy?: () => ChronicleWindowPolicy;
  onStatus?(status: DemonstrationStatus): void;
  /** Called when a limit or capture failure ends the recording by itself. */
  onAutoStop?(recording: DemonstrationRecording): void;
  now?: () => number;
  schedule?: (callback: () => void, delayMs: number) => { cancel(): void };
  logger?: { warn(message: string): void };
}

export interface DemonstrationRecorder {
  start(options?: DemonstrationStartOptions): Promise<DemonstrationStartResult>;
  note(text: string): boolean;
  stop(): Promise<DemonstrationRecording | null>;
  tick(): Promise<void>;
  /** Locked screen or sleep: nothing is captured while any reason holds. */
  setPaused(reason: "locked" | "asleep", paused: boolean): void;
  status(): DemonstrationStatus;
  dispose(): Promise<void>;
}

interface RecordingState {
  startedAt: number;
  steps: DemonstrationStep[];
  actions: DemonstrationAction[];
  notes: { at: number; text: string }[];
  droppedActions: number;
  includeScreenshots: boolean;
  keptScreenshots: number;
  keptScreenshotChars: number;
  skippedScreenshots: number;
}

type StopReason = DemonstrationRecording["endReason"];

export function createDemonstrationRecorder(options: DemonstrationRecorderOptions): DemonstrationRecorder {
  const now = options.now ?? Date.now;
  const schedule =
    options.schedule ??
    ((callback: () => void, delayMs: number) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref?.();
      return { cancel: () => clearTimeout(timer) };
    });
  let recording: RecordingState | null = null;
  let timer: { cancel(): void } | null = null;
  let generation = 0;
  let busy = false;
  let stopping = false;
  let inputCaptureStarted = false;
  let finalizing: Promise<DemonstrationRecording | null> | null = null;
  let pendingActionDrain: Promise<"action-limit" | "action-buffer-limit" | "action-capture-unavailable" | null> | null = null;
  let lastWindowKey: string | null = null;
  const lastLinesByWindow = new Map<string, Set<string>>();
  let statusValue: DemonstrationStatus = { state: "idle" };
  const paused = new Set<"locked" | "asleep">();
  const policy = () => options.windowPolicy?.() ?? { excludedApps: [], recordBrowsers: false };

  const publish = (next: DemonstrationStatus) => {
    statusValue = next;
    options.onStatus?.(next);
  };
  const publishRecording = () => {
    if (recording) {
      publish({
        state: "recording",
        startedAt: recording.startedAt,
        steps: recording.steps.length,
        actions: recording.actions.length,
        notes: recording.notes.length,
      });
    }
  };

  const appendActionBatch = (target: RecordingState, raw: unknown): "action-limit" | "action-buffer-limit" | null => {
    const batch = parseDemonstrationActionBatch(raw);
    if (!batch) {
      target.droppedActions += 1;
      publishRecording();
      return "action-buffer-limit";
    }
    target.droppedActions += batch.dropped;
    for (const action of batch.events) {
      if (chronicleSkipReason(action, policy())) continue;
      if (action.bundleId && PROTECTED_BUNDLE_IDS.has(action.bundleId.toLowerCase())) continue;
      target.actions.push({
        ...action,
        ...(action.windowTitle ? { windowTitle: redactChronicleText(action.windowTitle) } : {}),
      });
      if (target.actions.length >= DEMONSTRATION_MAX_ACTIONS) break;
    }
    publishRecording();
    if (batch.dropped > 0) return "action-buffer-limit";
    if (target.actions.length >= DEMONSTRATION_MAX_ACTIONS) return "action-limit";
    return null;
  };

  const scheduleNext = () => {
    const current = generation;
    timer = schedule(() => {
      if (current !== generation) return;
      void tick().finally(() => {
        if (current === generation && recording && !stopping && paused.size === 0) scheduleNext();
      });
    }, DEMONSTRATION_INTERVAL_MS);
  };

  const finish = (endReason: StopReason, discard = false): Promise<DemonstrationRecording | null> => {
    if (finalizing) return finalizing;
    if (!recording) return Promise.resolve(null);
    stopping = true;
    timer?.cancel();
    timer = null;
    const currentRecording = recording;
    const currentGeneration = generation;
    finalizing = (async () => {
      // An already-issued drain owns any events it removed from the helper queue. Let it append
      // before asking the helper to stop and return the remaining events.
      if (pendingActionDrain) await pendingActionDrain;
      if (generation === currentGeneration) generation += 1;
      if (inputCaptureStarted) {
        try {
          if (discard) {
            await options.discardActionCapture();
          } else {
            const finalBatch = await options.stopActionCapture();
            if (recording === currentRecording) {
              const limit = appendActionBatch(currentRecording, finalBatch);
              if (limit && endReason === "stopped") endReason = limit;
            }
          }
        } catch {
          currentRecording.droppedActions += 1;
          if (!discard) endReason = "action-capture-unavailable";
          options.logger?.warn("[demonstration] final action capture could not be read");
          // A timed-out stop request may have closed the monitor without returning its response.
          // Send a discard as a second close attempt so the helper cannot keep observing input.
          await options.discardActionCapture().catch(() => undefined);
        }
      }
      inputCaptureStarted = false;
      if (recording !== currentRecording) return null;
      const result: DemonstrationRecording = {
        startedAt: currentRecording.startedAt,
        endedAt: now(),
        steps: currentRecording.steps,
        actions: currentRecording.actions,
        notes: currentRecording.notes,
        droppedActions: currentRecording.droppedActions,
        ...(currentRecording.includeScreenshots
          ? { includeScreenshots: true, skippedScreenshots: currentRecording.skippedScreenshots }
          : {}),
        endReason,
      };
      recording = null;
      stopping = false;
      finalizing = null;
      lastWindowKey = null;
      lastLinesByWindow.clear();
      publish({ state: "idle" });
      return result;
    })();
    return finalizing;
  };

  const autoStop = async (reason: StopReason): Promise<void> => {
    const done = await finish(reason);
    if (done) options.onAutoStop?.(done);
  };

  async function drainActions(current: number): Promise<"action-limit" | "action-buffer-limit" | "action-capture-unavailable" | null> {
    if (!recording || !inputCaptureStarted || stopping || paused.size > 0 || pendingActionDrain) return null;
    const target = recording;
    const drain = (async () => {
      try {
        const batch = await options.drainActionCapture();
        if (recording !== target || generation !== current || paused.size > 0) return null;
        return appendActionBatch(target, batch);
      } catch {
        if (recording !== target || generation !== current || paused.size > 0) return null;
        publish({ state: "unavailable", reason: "Manual action capture stopped unexpectedly; the recording was attached without later actions." });
        return "action-capture-unavailable";
      }
    })();
    pendingActionDrain = drain;
    try {
      return await drain;
    } finally {
      if (pendingActionDrain === drain) pendingActionDrain = null;
    }
  }

  async function tick(): Promise<void> {
    if (!recording || busy || stopping || paused.size > 0) return;
    const current = generation;
    if (now() - recording.startedAt >= DEMONSTRATION_MAX_DURATION_MS) {
      await autoStop("duration-limit");
      return;
    }
    busy = true;
    try {
      const actionLimit = await drainActions(current);
      if (actionLimit) {
        await autoStop(actionLimit);
        return;
      }
      if (!recording || current !== generation || stopping || paused.size > 0) return;
      const captured = await options.capture();
      if (!recording || current !== generation || stopping || paused.size > 0 || !captured.ok) return;
      if (chronicleSkipReason(captured, policy())) return;
      const raw = await options.recognizeText({ mimeType: captured.mimeType, data: captured.data });
      if (!recording || current !== generation || stopping || paused.size > 0) return;
      const text = prepareChronicleText(raw) ?? "";
      const windowKey = (captured.bundleId ?? captured.app) + "\u0000" + (captured.windowTitle ?? "");
      const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
      const seen = lastLinesByWindow.get(windowKey) ?? new Set<string>();
      const fresh = lines.filter((line) => !seen.has(line));
      const windowChanged = windowKey !== lastWindowKey;
      if (!windowChanged && fresh.length < MIN_NEW_LINES) return;
      for (const line of lines) seen.add(line);
      lastLinesByWindow.set(windowKey, seen);
      lastWindowKey = windowKey;
      let screenshot: { mimeType: string; data: string } | undefined;
      if (recording.includeScreenshots) {
        const image = { mimeType: captured.mimeType, data: captured.data };
        if (isDemonstrationScreenshotAllowed(image, recording.keptScreenshots, recording.keptScreenshotChars)) {
          screenshot = image;
          recording.keptScreenshots += 1;
          recording.keptScreenshotChars += image.data.length;
        } else {
          recording.skippedScreenshots += 1;
        }
      }
      recording.steps.push({
        at: now(),
        app: captured.app,
        ...(captured.bundleId ? { bundleId: captured.bundleId } : {}),
        ...(captured.windowTitle ? { windowTitle: redactChronicleText(captured.windowTitle) } : {}),
        text: fresh.join("\n").slice(0, DEMONSTRATION_STEP_TEXT_MAX_CHARS),
        ...(screenshot ? { screenshot } : {}),
      });
      publishRecording();
      if (recording.steps.length >= DEMONSTRATION_MAX_STEPS) await autoStop("step-limit");
    } catch {
      options.logger?.warn("[demonstration] capture failed");
    } finally {
      busy = false;
    }
  }

  return {
    async start(startOptions) {
      if (recording || stopping) return { ok: false, code: "already-recording", message: "A demonstration is already being recorded." };
      // Probe once: the screenshot source preflights Screen Recording and never prompts.
      const probe = await options.capture();
      if (!probe.ok && probe.code === "screen_recording_permission_missing") {
        publish({ state: "permission-missing" });
        return { ok: false, code: "permission-missing", message: "Recording a demonstration needs the Screen Recording permission. Grant it in Settings → Computer Use." };
      }
      if (!probe.ok && (probe.code === "helper_unavailable" || probe.code === "not_supported")) {
        publish({ state: "unavailable", reason: "The screen reader helper is not available." });
        return { ok: false, code: "unavailable", message: "Recording needs Orvlet's Computer Use helper on macOS." };
      }
      try {
        await options.startActionCapture();
      } catch (error) {
        // If the helper started its monitor but the start response was lost, close it before
        // returning an unavailable result. A failed permission preflight makes this a no-op.
        await options.discardActionCapture().catch(() => undefined);
        const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
        const message =
          code === "input_monitoring_permission_missing"
            ? "Recording manual actions needs Input Monitoring. Grant Orvlet access in System Settings → Privacy & Security → Input Monitoring, then start again. Orvlet will not request it for you."
            : code === "accessibility_permission_missing"
              ? "Recording manual actions needs Accessibility to identify secure fields. Grant Orvlet access in System Settings → Privacy & Security → Accessibility, then start again. Orvlet will not request it for you."
              : "Manual action capture is unavailable. Check the Computer Use helper and its permissions, then try again.";
        publish({ state: "unavailable", reason: message });
        return { ok: false, code: "unavailable", message };
      }
      generation += 1;
      recording = { startedAt: now(), steps: [], actions: [], notes: [], droppedActions: 0, includeScreenshots: startOptions?.includeScreenshots === true, keptScreenshots: 0, keptScreenshotChars: 0, skippedScreenshots: 0 };
      finalizing = null;
      stopping = false;
      inputCaptureStarted = true;
      publishRecording();
      scheduleNext();
      return { ok: true };
    },
    note(text) {
      const trimmed = text.trim();
      if (!recording || stopping || !trimmed || recording.notes.length >= DEMONSTRATION_MAX_NOTES) return false;
      recording.notes.push({ at: now(), text: trimmed.slice(0, 2_000) });
      publishRecording();
      return true;
    },
    stop: () => finish("stopped"),
    tick,
    setPaused(reason, value) {
      const before = paused.size;
      if (value) paused.add(reason);
      else paused.delete(reason);
      if (paused.size > 0 && before === 0) {
        // A drain already in flight becomes stale; discarding the helper queue prevents lock-screen
        // activity from appearing after resume.
        generation += 1;
        timer?.cancel();
        timer = null;
        if (recording && inputCaptureStarted) {
          inputCaptureStarted = false;
          void options.discardActionCapture().catch(() => undefined);
        }
      }
      if (paused.size === 0 && before > 0 && recording && !stopping) {
        const current = recording;
        generation += 1;
        const currentGeneration = generation;
        void options.startActionCapture().then(
          () => {
            if (recording !== current || generation !== currentGeneration || paused.size > 0 || stopping) {
              void options.discardActionCapture().catch(() => undefined);
              return;
            }
            inputCaptureStarted = true;
            scheduleNext();
          },
          () => {
            if (recording !== current || generation !== currentGeneration || paused.size > 0) return;
            publish({ state: "unavailable", reason: "Manual action capture could not resume after the Mac unlocked or woke." });
            void autoStop("action-capture-unavailable");
          },
        );
      }
    },
    status: () => statusValue,
    async dispose() {
      if (recording) await finish("stopped", true);
    },
  };
}
