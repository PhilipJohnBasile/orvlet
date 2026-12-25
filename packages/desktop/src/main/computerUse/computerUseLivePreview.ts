import {
  extractComputerUseScreenshot,
  type ComputerUsePreviewFrame,
  type ComputerUsePreviewState,
} from "@orvlet/shared";
import { ComputerUseHelperError, type ComputerUseHelperClient } from "./computerUseHelperClient.js";
import type { ComputerUseActor } from "./computerUseControllerTypes.js";

const PREVIEW_MAX_IMAGE_EDGE = 800;
/**
 * Above the helper's own 10-second capture budget, so a slow capture is answered by the helper as
 * `screenshot_failed` and a refresh does not end the shared capture helper.
 */
const PREVIEW_CAPTURE_TIMEOUT_MS = 12_000;

type ActiveComputerUse = ComputerUseActor & {
  appName: string;
  target: string;
  interrupt(): void;
};

interface ComputerUseLivePreviewOptions {
  getActive(): ActiveComputerUse | null;
  /** Main owns agent admission; refreshes never wait behind agent work. */
  isAgentRequestInFlight?(): boolean;
  isSupported(): boolean;
  helperPath: string | null;
  /**
   * The single helper process that performs ScreenCaptureKit captures (the agent's helper). While
   * a second helper process also captures, window captures in both processes stall on macOS, so
   * refresh frames never come from another process (specs/computer-use.md, "One capture process").
   */
  captureHelper(): ComputerUseHelperClient;
  createHelper(executablePath: string): ComputerUseHelperClient;
  createPreviewHelper?(executablePath: string): ComputerUseHelperClient;
  previewIntervalMs?: number;
  previewHelperIdleMs?: number;
  now?(): number;
  onPreviewFrame?(frame: ComputerUsePreviewFrame, ownerWindowId: number): void;
  onPreviewState?(state: ComputerUsePreviewState, ownerWindowId: number): void;
}

/**
 * Schedules refresh frames on the capture helper, owns the observation helper (which never
 * captures) and routes preview state to its task's renderer window.
 */
export function createComputerUseLivePreview(options: ComputerUseLivePreviewOptions) {
  const now = options.now ?? Date.now;
  const wantedWindows = new Set<number>();
  let helper: ComputerUseHelperClient | null = null;
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  let helperIdleTimer: ReturnType<typeof setTimeout> | undefined;
  let captureInFlight = false;
  /** Bumped by Stop, lock and dispose: a refresh admitted before that never dispatches a capture. */
  let generation = 0;
  let ownerWindowId: number | null = null;
  let state: ComputerUsePreviewState = {
    status: "idle",
    app: null,
    sessionId: null,
    workspaceKey: null,
  };

  const getHelper = (): ComputerUseHelperClient => {
    if (!options.helperPath) throw new ComputerUseHelperError("helper_unavailable", "The Computer Use helper is not installed.");
    if (!helper) {
      helper = (options.createPreviewHelper ?? options.createHelper)(options.helperPath);
      helper.setDiagnosticRole?.("preview");
    }
    return helper;
  };

  const endObservationHelper = (): void => {
    clearTimeout(helperIdleTimer);
    helperIdleTimer = undefined;
    const helperToEnd = helper;
    helper = null;
    void helperToEnd?.terminate("helper_unavailable", "The live preview ended.");
  };

  /** Stop, lock and quit: also fences any refresh admitted before this point. */
  const endHelper = (): void => {
    generation += 1;
    endObservationHelper();
  };

  const scheduleHelperEnd = (): void => {
    clearTimeout(helperIdleTimer);
    helperIdleTimer = setTimeout(endObservationHelper, options.previewHelperIdleMs ?? 10_000);
  };

  const withHelper = async <T>(use: (client: ComputerUseHelperClient) => Promise<T>): Promise<T> => {
    clearTimeout(helperIdleTimer);
    try {
      return await use(getHelper());
    } finally {
      scheduleHelperEnd();
    }
  };

  const setState = (
    next: ComputerUsePreviewState,
    nextOwnerWindowId = options.getActive()?.ownerWindowId ?? ownerWindowId,
  ): void => {
    if (
      next.status === state.status &&
      next.app === state.app &&
      next.sessionId === state.sessionId &&
      next.workspaceKey === state.workspaceKey &&
      nextOwnerWindowId === ownerWindowId
    ) return;

    if (ownerWindowId !== null && ownerWindowId !== nextOwnerWindowId) {
      options.onPreviewState?.(
        { status: "idle", app: null, sessionId: null, workspaceKey: null },
        ownerWindowId,
      );
    }
    state = next;
    ownerWindowId = nextOwnerWindowId;
    if (nextOwnerWindowId !== null) options.onPreviewState?.(next, nextOwnerWindowId);
  };

  const emitFrame = (
    actor: ComputerUseActor,
    appName: string,
    result: unknown,
    source: ComputerUsePreviewFrame["source"],
  ): boolean => {
    const image = extractComputerUseScreenshot(result);
    if (!image || !actor.workspaceKey) return false;
    options.onPreviewFrame?.({
      sessionId: actor.sessionId,
      workspaceKey: actor.workspaceKey,
      app: appName,
      ...image,
      capturedAt: now(),
      source,
    }, actor.ownerWindowId);
    return true;
  };

  const captureFrame = async (): Promise<void> => {
    const actor = options.getActive();
    if (
      !actor ||
      !actor.workspaceKey ||
      !wantedWindows.has(actor.ownerWindowId) ||
      captureInFlight ||
      options.isAgentRequestInFlight?.() ||
      !options.helperPath
    ) return;
    captureInFlight = true;
    const admitted = generation;
    try {
      const client = options.captureHelper();
      // Preflight only (CGPreflightScreenCaptureAccess); never shows the system prompt.
      const permissions = (await client.request("permissions", {}, { timeoutMs: 5_000 })) as {
        screenRecording?: unknown;
      };
      if (options.getActive() !== actor || !wantedWindows.has(actor.ownerWindowId) ||
          options.isAgentRequestInFlight?.() || generation !== admitted || options.captureHelper() !== client) return;
      if (permissions.screenRecording !== true) {
        setState({
          status: "permission-missing",
          app: actor.appName,
          sessionId: actor.sessionId,
          workspaceKey: actor.workspaceKey,
        }, actor.ownerWindowId);
        return;
      }

      const result = await client.request(
        "screenshot",
        { app: actor.target, maxImageEdge: PREVIEW_MAX_IMAGE_EDGE, observeOnly: true },
        { timeoutMs: PREVIEW_CAPTURE_TIMEOUT_MS },
      );
      if (options.getActive() !== actor || !wantedWindows.has(actor.ownerWindowId)) return;
      if (!emitFrame(actor, actor.appName, result, "preview")) {
        setState({
          status: "unavailable",
          app: actor.appName,
          sessionId: actor.sessionId,
          workspaceKey: actor.workspaceKey,
        }, actor.ownerWindowId);
        return;
      }
      setState({
        status: "live",
        app: actor.appName,
        sessionId: actor.sessionId,
        workspaceKey: actor.workspaceKey,
      }, actor.ownerWindowId);
    } catch (error) {
      if (options.getActive() !== actor || !wantedWindows.has(actor.ownerWindowId)) return;
      const permissionMissing = error instanceof ComputerUseHelperError && error.code === "screen_recording_permission_missing";
      setState({
        status: permissionMissing ? "permission-missing" : "unavailable",
        app: actor.appName,
        sessionId: actor.sessionId,
        workspaceKey: actor.workspaceKey,
      }, actor.ownerWindowId);
      // A failed refresh only marks its preview stale.
    } finally {
      captureInFlight = false;
    }
  };

  const sync = (): void => {
    const active = options.getActive();
    const shouldRefresh = Boolean(active && wantedWindows.has(active.ownerWindowId)) && options.isSupported();
    if (shouldRefresh && refreshTimer === undefined) {
      refreshTimer = setInterval(() => void captureFrame(), options.previewIntervalMs ?? 1_500);
      void captureFrame();
    } else if (!shouldRefresh && refreshTimer !== undefined) {
      clearInterval(refreshTimer);
      refreshTimer = undefined;
    }

    if (!active) {
      setState({
        status: "idle",
        app: null,
        sessionId: state.sessionId ?? null,
        workspaceKey: state.workspaceKey ?? null,
      });
      return;
    }

    if (
      state.app === active.appName &&
      state.status !== "idle" &&
      state.sessionId === active.sessionId &&
      state.workspaceKey === (active.workspaceKey ?? null)
    ) return;

    const keepMissing =
      state.status === "permission-missing" &&
      state.app === active.appName &&
      state.sessionId === active.sessionId &&
      state.workspaceKey === (active.workspaceKey ?? null);
    setState({
      status: keepMissing ? "permission-missing" : "live",
      app: active.appName,
      sessionId: active.sessionId,
      workspaceKey: active.workspaceKey ?? null,
    }, active.ownerWindowId);
  };

  return {
    withHelper,
    isHelperAlive: () => helper !== null,
    endHelper,
    emitAgentFrame: (actor: ComputerUseActor, appName: string, result: unknown) =>
      emitFrame(actor, appName, result, "agent"),
    sync,
    setWanted(windowId: number, wanted: boolean) {
      if (wanted) wantedWindows.add(windowId);
      else wantedWindows.delete(windowId);
      sync();
    },
    getStateForWindow(windowId: number): ComputerUsePreviewState {
      return ownerWindowId === windowId
        ? state
        : { status: "idle", app: null, sessionId: null, workspaceKey: null };
    },
    dispose() {
      generation += 1;
      wantedWindows.clear();
      sync();
      endHelper();
    },
  };
}
