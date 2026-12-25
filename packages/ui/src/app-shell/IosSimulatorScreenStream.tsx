// Live iOS Simulator screen stream and pointer input for the device screen side pane.
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { CircleDotIcon, PauseIcon, RefreshCwIcon, SmartphoneIcon, TriangleAlertIcon } from "lucide-react";
import {
  classifyDeviceScreenGesture,
  mapDeviceScreenPoint,
  type MobileDeviceScreenInput,
  type MobileDeviceScreenInputRequest,
} from "@orvlet/shared/mobile-devices";
import {
  DEFAULT_SIMULATOR_DISPLAY_SETTINGS,
  normalizeSimulatorDisplaySettings,
  shouldShowSimulatorFrame,
  simulatorDisplaySize,
  type SimulatorDisplaySettings,
} from "@orvlet/shared/simulator-controls";
import { Button } from "@/components/ui/button.js";
import { SimulatorCaptureCadence } from "@/app-shell/SimulatorCaptureCadence.js";
import { SimulatorControlBar } from "@/app-shell/SimulatorControlBar.js";
import { useSimulatorControls } from "@/hooks/useSimulatorControls.js";
import { useAgentDrivesSimulator } from "@/lib/simulatorAgentActivity.js";
import { registerSimulatorCommandTarget } from "@/lib/simulatorCommandBridge.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { requestOpenDeviceScreen } from "@/lib/deviceScreenBridge.js";
import type { DeviceScreenSidePaneTab } from "@/lib/workspaceSidePane.js";

/** View-only fallback cadence (specs/device-tools.md): next screenshot 0.5 s after the last one. */
const IOS_CAPTURE_INTERVAL_MS = 500;
const IOS_CAPTURE_RETRY_MS = 3_000;
type DisplayedFrame = { src: string; sequence: number; targetFps?: number; cadenceReason?: string };

interface IosSimulatorScreenStreamProps {
  tab: DeviceScreenSidePaneTab;
  /** The tab is selected and the side pane is shown. */
  visible: boolean;
  workspacePath: string;
  workspaceIdentity?: string;
  /** Moves the pane into its own window (the side pane's pop-out). */
  onDetach?: () => void;
}

const DISPLAY_SETTINGS_KEY = "orvlet.simulatorPane.display";

function loadDisplaySettings(): SimulatorDisplaySettings {
  try {
    return normalizeSimulatorDisplaySettings(JSON.parse(globalThis.localStorage?.getItem(DISPLAY_SETTINGS_KEY) ?? "null"));
  } catch {
    return DEFAULT_SIMULATOR_DISPLAY_SETTINGS;
  }
}

function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(() => typeof document === "undefined" || document.visibilityState !== "hidden");
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

export function IosSimulatorScreenStream({ tab, visible, workspacePath, workspaceIdentity, onDetach }: IosSimulatorScreenStreamProps) {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const documentVisible = useDocumentVisible();
  const [frame, setFrame] = useState<DisplayedFrame | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);
  const [inputAvailable, setInputAvailable] = useState(false);
  const [inputUnavailableReason, setInputUnavailableReason] = useState<string | null>(null);
  const [permissionSettings, setPermissionSettings] = useState<"accessibility" | "screenRecording" | null>(null);
  // Live view unavailable: show view-only simctl screenshots instead (specs/ios-simulator-stream.md).
  const [fallback, setFallback] = useState(false);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const streamIdRef = useRef<string | null>(null);
  const gestureRef = useRef<{ clientX: number; clientY: number; point: { x: number; y: number }; startedAt: number } | null>(null);
  const live = visible && documentVisible;
  const deviceId = tab.deviceId ?? "";
  const [settings, setSettings] = useState(loadDisplaySettings);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);
  const controls = useSimulatorControls(deviceId, workspacePath);
  const agentDriving = useAgentDrivesSimulator(tab.ownerTaskId, deviceId);
  const refreshMenu = controls.refreshMenu;
  useEffect(() => {
    if (live && deviceId) refreshMenu();
  }, [deviceId, live, refreshMenu]);
  // While this pane is shown it is the target of the command palette's device entries (lib/simulatorCommandBridge.ts).
  const controlsRef = useRef(controls);
  useEffect(() => { controlsRef.current = controls; });
  const controlsAvailable = controls.available;
  useEffect(() => {
    if (!live || !controlsAvailable) return;
    return registerSimulatorCommandTarget((command) => {
      const current = controlsRef.current;
      if (command === "screenshot") current.screenshot();
      else if (command === "record") current.toggleRecording();
      else if (command === "rotate_left") current.rotate("left");
      else if (command === "rotate_right") current.rotate("right");
      else current.press(command);
    });
  }, [live, controlsAvailable]);
  const changeSettings = (next: SimulatorDisplaySettings) => {
    setSettings(next);
    try { globalThis.localStorage?.setItem(DISPLAY_SETTINGS_KEY, JSON.stringify(next)); } catch { /* display settings are optional */ }
  };
  const openDevice = (udid: string) => {
    if (udid === deviceId) return;
    const entry = controls.menu?.find((candidate) => candidate.udid === udid);
    requestOpenDeviceScreen({
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      rootSessionId: tab.ownerTaskId,
      device: { platform: "ios", id: udid, name: entry?.name ?? udid },
      replaceTabId: tab.id,
    });
  };
  const onShortcut = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!live || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || !controls.available) return;
    const key = event.key.toLowerCase();
    if (key !== "s" && key !== "r") return;
    event.preventDefault();
    event.stopPropagation();
    if (key === "s") controls.screenshot();
    else controls.toggleRecording();
  };

  useEffect(() => {
    const start = platform?.startMobileDeviceScreenStream;
    const stop = platform?.stopMobileDeviceScreenStream;
    const subscribe = platform?.onMobileDeviceScreenStreamEvent;
    if (!live || !deviceId) return;
    setFallback(false);
    setCaptureError(null);
    if (!start || !stop || !subscribe) {
      setFrame(null);
      setError("Live iOS Simulator streaming is unavailable in this desktop version.");
      setInputAvailable(false);
      setFallback(true);
      return;
    }

    const streamId = crypto.randomUUID().toLowerCase();
    let cancelled = false;
    let highestSequence = 0;
    let lastShownAt: number | undefined;
    let pendingFrame: DisplayedFrame | undefined;
    let pendingTimer: ReturnType<typeof setTimeout> | undefined;
    const showFrame = (next: DisplayedFrame) => {
      pendingFrame = undefined;
      lastShownAt = Date.now();
      setFrame(next);
      setError(null);
    };
    streamIdRef.current = streamId;
    setFrame(null);
    setError(null);
    setInputError(null);
    setInputAvailable(false);
    setInputUnavailableReason(null);
    setPermissionSettings(null);
    const unsubscribe = subscribe((event) => {
      if (cancelled || streamIdRef.current !== streamId) return;
      if (event.type === "frame") {
        const next = event.frame;
        if (next.streamId !== streamId || next.sequence <= highestSequence) return;
        highestSequence = next.sequence;
        const shown: DisplayedFrame = {
          src: `data:${next.mimeType};base64,${next.data}`,
          sequence: next.sequence,
          targetFps: next.targetFps,
          cadenceReason: next.cadenceReason,
        };
        const settingsNow = settingsRef.current;
        if (shouldShowSimulatorFrame(settingsNow, lastShownAt, Date.now())) {
          if (pendingTimer !== undefined) clearTimeout(pendingTimer);
          pendingTimer = undefined;
          showFrame(shown);
          return;
        }
        // Too soon for the chosen frame rate: keep only the newest frame and show it when due.
        pendingFrame = shown;
        pendingTimer ??= setTimeout(() => {
          pendingTimer = undefined;
          if (!cancelled && pendingFrame && streamIdRef.current === streamId) showFrame(pendingFrame);
        }, Math.max(0, 1000 / settingsNow.frameRate - (Date.now() - (lastShownAt ?? 0))));
        return;
      }
      if (event.streamId !== streamId) return;
      streamIdRef.current = null;
      gestureRef.current = null;
      setInputAvailable(false);
      setError(event.message);
      setFallback(true);
      if (event.code === "screen_recording_permission_missing") setPermissionSettings("screenRecording");
      else if (event.code === "accessibility_permission_missing") setPermissionSettings("accessibility");
    });
    void start({ streamId, deviceId }).then((result) => {
      if (cancelled) {
        void stop(streamId).catch(() => undefined);
        return;
      }
      if (streamIdRef.current !== streamId) return;
      if (!result.ok) {
        streamIdRef.current = null;
        setError(result.message);
        setFallback(true);
        if (result.code === "screen_recording_permission_missing") setPermissionSettings("screenRecording");
        else if (result.code === "accessibility_permission_missing") setPermissionSettings("accessibility");
        return;
      }
      setInputAvailable(result.inputAvailable);
      setInputUnavailableReason(result.inputUnavailableReason ?? null);
      if (!result.inputAvailable && result.inputUnavailableReason?.toLowerCase().includes("accessibility")) {
        setPermissionSettings("accessibility");
      }
    }).catch((streamError: unknown) => {
      if (!cancelled && streamIdRef.current === streamId) {
        streamIdRef.current = null;
        setInputAvailable(false);
        setError(streamError instanceof Error ? streamError.message : String(streamError));
        setFallback(true);
      }
    });
    return () => {
      cancelled = true;
      if (pendingTimer !== undefined) clearTimeout(pendingTimer);
      gestureRef.current = null;
      unsubscribe();
      if (streamIdRef.current === streamId) streamIdRef.current = null;
      void stop(streamId).catch(() => undefined);
    };
  }, [deviceId, live, platform]);

  // View-only fallback: one simctl screenshot at a time while the tab is shown; never input.
  useEffect(() => {
    const capture = platform?.captureMobileDeviceScreen;
    if (!fallback || !live || !deviceId || !capture) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loop = async () => {
      let delay = IOS_CAPTURE_INTERVAL_MS;
      try {
        const result = await capture({ platform: "ios", deviceId });
        if (cancelled) return;
        if (result.ok) {
          // Sequence 0: a captured image is never an input target.
          setFrame({ src: `data:${result.mimeType};base64,${result.data}`, sequence: 0 });
          setCaptureError(null);
        } else {
          setCaptureError(result.message);
          delay = IOS_CAPTURE_RETRY_MS;
        }
      } catch (failure) {
        if (cancelled) return;
        setCaptureError(failure instanceof Error ? failure.message : String(failure));
        delay = IOS_CAPTURE_RETRY_MS;
      }
      if (!cancelled) timer = setTimeout(() => void loop(), delay);
    };
    void loop();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [deviceId, fallback, live, platform]);

  const sendInput = platform?.sendMobileDeviceScreenInput;
  const inputEnabled = live && !error && inputAvailable && Boolean(sendInput) && Boolean(frame?.sequence) && Boolean(streamIdRef.current);
  const send = useCallback((input: MobileDeviceScreenInput) => {
    if (!sendInput || !inputEnabled || !frame?.sequence || input.kind === "key") return;
    const streamId = streamIdRef.current;
    if (!streamId) return;
    const request: MobileDeviceScreenInputRequest = { platform: "ios", deviceId, streamId, frameSequence: frame.sequence, input };
    void sendInput(request)
      .then((result) => {
        if (streamIdRef.current !== streamId) return;
        setInputError(result.ok ? null : result.message);
        if (!result.ok && result.code === "accessibility_permission_missing") setPermissionSettings("accessibility");
      })
      .catch((sendError: unknown) => {
        if (streamIdRef.current === streamId) setInputError(sendError instanceof Error ? sendError.message : String(sendError));
      });
  }, [deviceId, frame?.sequence, inputEnabled, sendInput]);

  const toImagePoint = (event: ReactPointerEvent<HTMLImageElement>) => {
    const image = event.currentTarget;
    const box = image.getBoundingClientRect();
    return mapDeviceScreenPoint(
      { x: event.clientX - box.left, y: event.clientY - box.top },
      { width: box.width, height: box.height },
      { width: image.naturalWidth, height: image.naturalHeight },
    );
  };
  const onPointerDown = (event: ReactPointerEvent<HTMLImageElement>) => {
    if (!inputEnabled || event.button !== 0) return;
    const point = toImagePoint(event);
    if (!point) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    gestureRef.current = { clientX: event.clientX, clientY: event.clientY, point, startedAt: Date.now() };
  };
  const onPointerUp = (event: ReactPointerEvent<HTMLImageElement>) => {
    const start = gestureRef.current;
    gestureRef.current = null;
    if (!start || !inputEnabled) return;
    if (classifyDeviceScreenGesture(start, event) === "tap") {
      send({ kind: "tap", x: start.point.x, y: start.point.y });
      return;
    }
    const end = toImagePoint(event);
    if (!end) return;
    send({ kind: "swipe", x: start.point.x, y: start.point.y, toX: end.x, toY: end.y, durationMs: Date.now() - start.startedAt });
  };

  const name = tab.deviceName ?? deviceId;
  const shownSize = naturalSize ? simulatorDisplaySize(settings, naturalSize.width, naturalSize.height) : null;
  const isLiveStream = live && !fallback && !error;
  const isSnapshotMode = fallback && live;
  const statusPill = (
    <span
      className={
        isLiveStream
          ? "inline-flex shrink-0 items-center gap-1 text-ui-sm font-medium text-success"
          : "inline-flex shrink-0 items-center gap-1 text-ui-sm text-foreground-subtle"
      }
      data-testid="device-screen-status"
    >
      {isLiveStream ? <CircleDotIcon className="size-3 shrink-0" aria-hidden="true" />
        : isSnapshotMode ? <RefreshCwIcon className="size-3 shrink-0" aria-hidden="true" />
        : <PauseIcon className="size-3 shrink-0" aria-hidden="true" />}
      {intl.formatMessage({ id: isLiveStream ? "deviceScreen.status.live" : isSnapshotMode ? "deviceScreen.status.snapshot" : "deviceScreen.status.paused" })}
    </span>
  );
  const openOtherDevices = () => requestOpenDeviceScreen({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), rootSessionId: tab.ownerTaskId });
  const otherDevicesButton = (
    <Button type="button" variant="ghost" size="sm" className="h-7 shrink-0 px-2 text-ui-sm text-foreground-subtle hover:text-foreground" onClick={openOtherDevices}>
      {intl.formatMessage({ id: "deviceScreen.otherDevices" })}
    </Button>
  );
  return (
    <div className="flex h-full min-h-0 flex-col outline-none" data-testid="device-screen-viewer" tabIndex={-1} onKeyDown={onShortcut}>
      {!controls.available ? (
        <>
          <div className="flex shrink-0 items-center gap-1.5 px-3 pb-1.5 pt-2.5">
            <SmartphoneIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
            <h2 className="min-w-0 flex-1 truncate text-ui-sm font-semibold text-foreground" title={deviceId}>{name}</h2>
            {statusPill}
            {otherDevicesButton}
          </div>
          {!error || !fallback ? (
            <p className="px-3 pb-1 text-ui-sm text-foreground-subtle">
              {`${intl.formatMessage({ id: "deviceScreen.platform.ios" })} · `}
              {inputAvailable ? intl.formatMessage({ id: "deviceScreen.input.iosHint" }) : inputUnavailableReason ?? intl.formatMessage({ id: "deviceScreen.input.iosViewOnly" })}
            </p>
          ) : null}
        </>
      ) : (
        <SimulatorControlBar
          controls={controls}
          deviceId={deviceId}
          settings={settings}
          onSettings={changeSettings}
          onOpenDevice={openDevice}
          onOtherDevices={openOtherDevices}
          agentDriving={agentDriving}
          statusBadge={statusPill}
          {...(onDetach ? { onDetach } : {})}
        />
      )}
      {permissionSettings && platform?.openComputerUsePermissionSettings ? (
        <div className="flex shrink-0 px-3 pt-1.5">
          <Button type="button" variant="outline" size="xs" onClick={() => void platform.openComputerUsePermissionSettings?.(permissionSettings)}>
            {intl.formatMessage({ id: `deviceScreen.permission.open.${permissionSettings}` })}
          </Button>
        </div>
      ) : null}
      {error && fallback ? (
        <div
          className="mx-3 mt-2 flex items-center gap-2 rounded-xl border border-warning/45 bg-warning/10 px-2.5 py-1.5 text-ui-sm text-foreground"
          data-testid="device-screen-fallback"
        >
          <TriangleAlertIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
          <span className="min-w-0 flex-1 leading-4">{intl.formatMessage({ id: "deviceScreen.ios.fallback" }, { message: error.replace(/\.+$/u, "") })}</span>
          <Button type="button" variant="outline" size="sm" className="h-7 shrink-0 px-2 text-ui-sm" onClick={() => { setFallback(false); setError(null); controls.refreshMenu(); }}>
            {intl.formatMessage({ id: "common.retry" })}
          </Button>
        </div>
      ) : error ? (
        <p role="alert" className="px-3 pt-1.5 text-ui-sm text-destructive">{intl.formatMessage({ id: "deviceScreen.error" }, { message: error })}</p>
      ) : null}
      {isLiveStream && frame?.targetFps !== undefined ? (
        <SimulatorCaptureCadence targetFps={frame.targetFps} reason={frame.cadenceReason} />
      ) : null}
      {captureError ? <p role="alert" className="px-3 pt-1.5 text-ui-sm text-destructive">{intl.formatMessage({ id: "deviceScreen.error" }, { message: captureError })}</p> : null}
      {inputError ? <p role="alert" className="px-3 pt-1.5 text-ui-sm text-destructive">{intl.formatMessage({ id: "deviceScreen.input.error" }, { message: inputError })}</p> : null}
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden px-4 pb-6 pt-3">
        {frame ? (
          <img
            src={frame.src}
            alt={intl.formatMessage({ id: "deviceScreen.alt" }, { name })}
            className={`max-h-full max-w-full touch-none select-none rounded-xl border border-border bg-card p-1.5 object-contain shadow-md${inputEnabled ? " cursor-pointer" : ""}`}
            draggable={false}
            style={shownSize ? { maxWidth: `min(100%, ${shownSize.width}px)`, maxHeight: `min(100%, ${shownSize.height}px)` } : undefined}
            onLoad={(event) => setNaturalSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
            data-testid="device-screen-image"
            onPointerDown={onPointerDown}
            onPointerUp={onPointerUp}
            onPointerCancel={() => { gestureRef.current = null; }}
          />
        ) : (
          <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-border bg-card px-8 py-12 text-center shadow-sm">
            <SmartphoneIcon className="size-6 text-foreground-subtlest" aria-hidden />
            <p className="text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "deviceScreen.status.waiting" })}</p>
          </div>
        )}
      </div>
    </div>
  );
}
