import { extractComputerUseScreenshot, type ComputerUsePreviewFrame, type ComputerUsePreviewState, type ComputerUseStatus } from "@orvlet/shared";
import { ComputerUseHelperError, type ComputerUseHelperClient } from "./computerUseHelperClient.js";
import type { ComputerUseActor, ComputerUseControllerOptions } from "./computerUseControllerTypes.js";

const PREVIEW_MAX_IMAGE_EDGE = 800;
const PREVIEW_CAPTURE_TIMEOUT_MS = 8_000;

interface PreviewActive extends ComputerUseActor {
  appName: string;
  target: string;
}

type WithPreviewHelper = <T>(use: (helper: ComputerUseHelperClient) => Promise<T>) => Promise<T>;

/** Owns the screenshot-only helper, live preview timers and owner-window routing. */
export function createComputerUsePreviewManager(
  options: ComputerUseControllerOptions,
  unsupportedReason: () => ComputerUseStatus["unsupportedReason"],
  getActive: () => PreviewActive | null,
) {
  const now = options.now ?? Date.now;
  const previewWantedWindows = new Set<number>();
  let previewHelper: ComputerUseHelperClient | null = null;
  let previewTimer: ReturnType<typeof setInterval> | undefined;
  let previewHelperIdleTimer: ReturnType<typeof setTimeout> | undefined;
  let previewCaptureInFlight = false;
  let previewOwnerWindowId: number | null = null;
  let previewState: ComputerUsePreviewState = {
    status: "idle",
    app: null,
    sessionId: null,
    workspaceKey: null,
  };

  const setPreviewState = (
    next: ComputerUsePreviewState,
    ownerWindowId = getActive()?.ownerWindowId ?? previewOwnerWindowId,
  ): void => {
    if (
      next.status === previewState.status &&
      next.app === previewState.app &&
      next.sessionId === previewState.sessionId &&
      next.workspaceKey === previewState.workspaceKey &&
      ownerWindowId === previewOwnerWindowId
    ) return;
    previewState = next;
    previewOwnerWindowId = ownerWindowId;
    if (ownerWindowId !== null) options.onPreviewState?.(next, ownerWindowId);
  };

  const emitFrame = (
    actor: Pick<ComputerUseActor, "sessionId" | "ownerWindowId" | "workspaceKey">,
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

  const endPreviewHelper = (): void => {
    clearTimeout(previewHelperIdleTimer);
    previewHelperIdleTimer = undefined;
    const helperToEnd = previewHelper;
    previewHelper = null;
    void helperToEnd?.terminate("helper_unavailable", "The live preview ended.");
  };

  const withPreviewHelper: WithPreviewHelper = async <T,>(use: (helper: ComputerUseHelperClient) => Promise<T>): Promise<T> => {
    clearTimeout(previewHelperIdleTimer);
    try {
      return await use((previewHelper ??= (options.createPreviewHelper ?? options.createHelper)(options.helperPath!)));
    } finally {
      clearTimeout(previewHelperIdleTimer);
      previewHelperIdleTimer = setTimeout(endPreviewHelper, options.previewHelperIdleMs ?? 10_000);
    }
  };

  const capturePreviewFrame = async (): Promise<void> => {
    const actor = getActive();
    if (
      !actor ||
      !actor.workspaceKey ||
      !previewWantedWindows.has(actor.ownerWindowId) ||
      previewCaptureInFlight ||
      !options.helperPath
    ) return;
    previewCaptureInFlight = true;
    clearTimeout(previewHelperIdleTimer);
    try {
      previewHelper ??= (options.createPreviewHelper ?? options.createHelper)(options.helperPath);
      // Preflight only (CGPreflightScreenCaptureAccess): never shows the system prompt.
      const permissions = (await previewHelper.request("permissions", {}, { timeoutMs: 5_000 })) as {
        screenRecording?: unknown;
      };
      if (getActive() !== actor) return;
      if (permissions.screenRecording !== true) {
        setPreviewState({ status: "permission-missing", app: actor.appName, sessionId: actor.sessionId, workspaceKey: actor.workspaceKey }, actor.ownerWindowId);
        return;
      }
      const result = await previewHelper.request(
        "screenshot",
        { app: actor.target, maxImageEdge: PREVIEW_MAX_IMAGE_EDGE, observeOnly: true },
        { timeoutMs: PREVIEW_CAPTURE_TIMEOUT_MS },
      );
      if (getActive() !== actor || !previewWantedWindows.has(actor.ownerWindowId)) return;
      if (!emitFrame(actor, actor.appName, result, "preview")) {
        setPreviewState({ status: "unavailable", app: actor.appName, sessionId: actor.sessionId, workspaceKey: actor.workspaceKey }, actor.ownerWindowId);
        return;
      }
      setPreviewState({ status: "live", app: actor.appName, sessionId: actor.sessionId, workspaceKey: actor.workspaceKey }, actor.ownerWindowId);
    } catch (error) {
      if (getActive() !== actor || !previewWantedWindows.has(actor.ownerWindowId)) return;
      const permissionMissing = error instanceof ComputerUseHelperError && error.code === "screen_recording_permission_missing";
      setPreviewState({ status: permissionMissing ? "permission-missing" : "unavailable", app: actor.appName, sessionId: actor.sessionId, workspaceKey: actor.workspaceKey }, actor.ownerWindowId);
      // A failed refresh only marks its preview stale; it never touches the agent's helper.
    } finally {
      previewCaptureInFlight = false;
      clearTimeout(previewHelperIdleTimer);
      previewHelperIdleTimer = setTimeout(endPreviewHelper, options.previewHelperIdleMs ?? 10_000);
    }
  };

  const syncPreviewLoop = (): void => {
    const active = getActive();
    const shouldRun = Boolean(active && previewWantedWindows.has(active.ownerWindowId)) && unsupportedReason() === undefined;
    if (shouldRun && previewTimer === undefined) {
      previewTimer = setInterval(() => void capturePreviewFrame(), options.previewIntervalMs ?? 1_500);
      void capturePreviewFrame();
    } else if (!shouldRun && previewTimer !== undefined) {
      clearInterval(previewTimer);
      previewTimer = undefined;
    }
    if (!active) {
      setPreviewState({
        status: "idle",
        app: null,
        sessionId: previewState.sessionId ?? null,
        workspaceKey: previewState.workspaceKey ?? null,
      });
    } else if (
      previewState.app !== active.appName ||
      previewState.status === "idle" ||
      previewState.sessionId !== active.sessionId ||
      previewState.workspaceKey !== (active.workspaceKey ?? null)
    ) {
      const keepMissing =
        previewState.status === "permission-missing" &&
        previewState.app === active.appName &&
        previewState.sessionId === active.sessionId &&
        previewState.workspaceKey === (active.workspaceKey ?? null);
      setPreviewState({
        status: keepMissing ? "permission-missing" : "live",
        app: active.appName,
        sessionId: active.sessionId,
        workspaceKey: active.workspaceKey ?? null,
      }, active.ownerWindowId);
    }
  };

  return {
    withPreviewHelper,
    withShooter: withPreviewHelper,
    emitFrame,
    endPreviewHelper,
    syncPreviewLoop,
    hasHelper: () => previewHelper !== null,
    setPreviewWanted(ownerWindowId: number, wanted: boolean) {
      if (wanted) previewWantedWindows.add(ownerWindowId);
      else previewWantedWindows.delete(ownerWindowId);
      syncPreviewLoop();
    },
    getPreviewStateForWindow(ownerWindowId: number): ComputerUsePreviewState {
      return previewOwnerWindowId === ownerWindowId
        ? previewState
        : { status: "idle", app: null, sessionId: null, workspaceKey: null };
    },
    clearPreviewWants() {
      previewWantedWindows.clear();
    },
  };
}
