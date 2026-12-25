// Device screen side pane tab (specs/device-tools.md "Device screen pane"): the live screen of one
// running simulator or emulator, or the list of running devices. Android supports taps, swipes and
// Back/Home/Recent keys; iOS uses a window-scoped stream and validated pointer input.
import { memo, useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { SmartphoneIcon } from "lucide-react";
import {
  classifyDeviceScreenGesture,
  mapDeviceScreenPoint,
  type MobileDeviceScreenInputRequest,
  type MobileDeviceScreenDevice,
  type MobileDeviceScreenInput,
  type MobileDeviceScreenList,
} from "@orvlet/shared/mobile-devices";
import { FRAMEBUFFER_DEFAULT_PORT, normalizeFramebufferHost } from "@orvlet/shared/framebuffer";
import { Button } from "@/components/ui/button.js";
import { Empty } from "@/components/ui/empty.js";
import { Input } from "@/components/ui/input.js";
import { SkeletonLines } from "@/components/ui/skeleton.js";
import { FramebufferViewer } from "./FramebufferViewer.js";
import { IosSimulatorScreenStream } from "./IosSimulatorScreenStream.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { requestOpenDeviceScreen } from "@/lib/deviceScreenBridge.js";
import type { DeviceScreenSidePaneTab } from "@/lib/workspaceSidePane.js";
import { logger } from "@/logger.js";
import { reportSimulatorLifecycle } from "@/lib/simulatorLifecycleReporter.js";

/** Pause after each capture finished before the next one starts. */
const CAPTURE_INTERVAL_MS = 300;
const RETRY_AFTER_ERROR_MS = 3_000;

function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(() => typeof document === "undefined" || document.visibilityState !== "hidden");
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

interface DeviceScreenSidePaneProps {
  tab: DeviceScreenSidePaneTab;
  /** The tab is the selected tab of its region and the side pane is shown. */
  visible: boolean;
  workspacePath: string;
  workspaceIdentity?: string;
  /** Pops the pane out into its own window; absent when it already is one. */
  onDetach?: () => void;
}

function DeviceList({ tab, visible, workspacePath, workspaceIdentity }: DeviceScreenSidePaneProps) {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const [list, setList] = useState<MobileDeviceScreenList | null>(null);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!platform?.listMobileDeviceScreens) return;
    setLoading(true);
    try {
      setList(await platform.listMobileDeviceScreens());
    } catch (error) {
      logger.warn("[device-screen] listing devices failed", error);
    } finally {
      setLoading(false);
    }
  }, [platform]);

  useEffect(() => {
    if (visible) void refresh();
  }, [refresh, visible]);

  const choose = (device: MobileDeviceScreenDevice) =>
    requestOpenDeviceScreen({
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      rootSessionId: tab.ownerTaskId,
      device: { platform: device.platform, id: device.id, name: device.name },
      replaceTabId: tab.id,
    });

  if (!platform?.listMobileDeviceScreens || list?.supported === false) {
    return <p className="p-4 text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "deviceScreen.unsupported" })}</p>;
  }
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="device-screen-list">
      <div className="flex shrink-0 items-center gap-2 px-4 pb-2 pt-3">
        <h2 className="min-w-0 flex-1 truncate text-ui-lg font-semibold text-foreground">
          {intl.formatMessage({ id: "deviceScreen.list.title" })}
        </h2>
        <Button type="button" variant="ghost" size="sm" disabled={loading} onClick={() => void refresh()}>
          {intl.formatMessage({ id: "deviceScreen.list.refresh" })}
        </Button>
      </div>
      <p className="px-4 pb-2 text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "deviceScreen.list.description" })}</p>
      <div className="min-h-0 flex-1 overflow-auto px-2">
        {list === null ? (
          <SkeletonLines widths={[70, 90, 60]} label={intl.formatMessage({ id: "deviceScreen.list.loading" })} className="px-2 py-1" />
        ) : list.devices.length === 0 ? (
          <Empty
            icon={<SmartphoneIcon />}
            title={intl.formatMessage({ id: "deviceScreen.list.empty" })}
            data-testid="device-screen-list-empty"
          />
        ) : (
          <ul className="space-y-0.5">
            {list.devices.map((device) => (
              <li key={`${device.platform}:${device.id}`}>
                <button
                  type="button"
                  disabled={!device.available}
                  onClick={() => choose(device)}
                  className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-surface-hover disabled:opacity-50"
                >
                  <SmartphoneIcon className="size-4 shrink-0 text-foreground-subtle" />
                  <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground">{device.name}</span>
                  <span className="shrink-0 text-ui-xs text-foreground-subtlest">
                    {device.reason ?? intl.formatMessage({ id: `deviceScreen.platform.${device.platform}` })}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {list?.notes.map((note) => (
          <p key={note} className="px-2 pt-2 text-ui-xs text-foreground-subtlest">
            {note}
          </p>
        ))}
      </div>
      {platform.framebuffer ? (
        <VncConnectForm tab={tab} visible={visible} workspacePath={workspacePath} {...(workspaceIdentity ? { workspaceIdentity } : {})} />
      ) : null}
    </div>
  );
}

function DeviceViewer({ tab, visible, workspacePath, workspaceIdentity }: DeviceScreenSidePaneProps) {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const documentVisible = useDocumentVisible();
  const [frame, setFrame] = useState<{ src: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);
  const wakeRef = useRef<(() => void) | null>(null);
  const inputOwnerRef = useRef<object | null>(null);
  const gestureRef = useRef<{ clientX: number; clientY: number; point: { x: number; y: number }; startedAt: number } | null>(null);
  const live = visible && documentVisible;
  const deviceId = tab.deviceId ?? "";

  useEffect(() => {
    const capture = platform?.captureMobileDeviceScreen;
    if (!live || !capture || !deviceId) return;
    const inputOwner = {};
    inputOwnerRef.current = inputOwner;
    setInputError(null);
    gestureRef.current = null;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    wakeRef.current = () => {
      if (running || cancelled) return;
      if (timer !== undefined) clearTimeout(timer);
      void loop();
    };
    const loop = async () => {
      running = true;
      let delay = CAPTURE_INTERVAL_MS;
      try {
        const result = await capture({ platform: "android", deviceId });
        if (cancelled) return;
        if (result.ok) {
          setFrame({ src: `data:${result.mimeType};base64,${result.data}` });
          setError(null);
        } else {
          setError(result.message);
          delay = RETRY_AFTER_ERROR_MS;
        }
      } catch (captureError) {
        if (cancelled) return;
        setError(captureError instanceof Error ? captureError.message : String(captureError));
        delay = RETRY_AFTER_ERROR_MS;
      }
      running = false;
      if (!cancelled) timer = setTimeout(() => void loop(), delay);
    };
    void loop();
    return () => {
      cancelled = true;
      if (inputOwnerRef.current === inputOwner) inputOwnerRef.current = null;
      gestureRef.current = null;
      wakeRef.current = null;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [deviceId, live, platform]);

  const sendInput = platform?.sendMobileDeviceScreenInput;
  const inputEnabled = live && !error && Boolean(sendInput) && Boolean(frame);
  const send = useCallback((input: MobileDeviceScreenInput) => {
    const owner = inputOwnerRef.current;
    if (!sendInput || !inputEnabled || !owner) return;
    const request: MobileDeviceScreenInputRequest = { platform: "android", deviceId, input };
    void sendInput(request)
      .then((result) => {
        if (inputOwnerRef.current !== owner) return;
        setInputError(result.ok ? null : result.message);
        wakeRef.current?.();
      })
      .catch((sendError: unknown) => {
        if (inputOwnerRef.current === owner) setInputError(sendError instanceof Error ? sendError.message : String(sendError));
      });
  }, [deviceId, inputEnabled, sendInput]);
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
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="device-screen-viewer">
      <div className="flex shrink-0 items-center gap-2 px-4 pb-2 pt-3">
        <SmartphoneIcon className="size-4 shrink-0 text-foreground-subtle" />
        <h2 className="min-w-0 flex-1 truncate text-ui-base font-semibold text-foreground" title={deviceId}>{name}</h2>
        <span className="shrink-0 text-ui-xs text-foreground-subtlest" data-testid="device-screen-status">
          {intl.formatMessage({ id: live ? "deviceScreen.status.live" : "deviceScreen.status.paused" })}
        </span>
        <Button type="button" variant="ghost" size="xs" onClick={() => requestOpenDeviceScreen({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          rootSessionId: tab.ownerTaskId,
        })}>
          {intl.formatMessage({ id: "deviceScreen.otherDevices" })}
        </Button>
      </div>
      <p className="px-4 pb-2 text-ui-xs text-foreground-subtlest">
        {intl.formatMessage({ id: "deviceScreen.platform.android" })}{" · "}{intl.formatMessage({ id: "deviceScreen.input.hint" })}
      </p>
      {sendInput ? (
        <div className="flex shrink-0 items-center gap-1 px-4 pb-2" data-testid="device-screen-keys">
          {(["back", "home", "app_switch"] as const).map((key) => (
            <Button key={key} type="button" variant="outline" size="xs" disabled={!inputEnabled} onClick={() => send({ kind: "key", key })}>
              {intl.formatMessage({ id: `deviceScreen.key.${key}` })}
            </Button>
          ))}
        </div>
      ) : null}
      {error ? <p role="alert" className="px-4 pb-2 text-ui-sm text-destructive">{intl.formatMessage({ id: "deviceScreen.error" }, { message: error })}</p> : null}
      {inputError ? <p role="alert" className="px-4 pb-2 text-ui-sm text-destructive">{intl.formatMessage({ id: "deviceScreen.input.error" }, { message: inputError })}</p> : null}
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4">
        {frame ? (
          <img
            src={frame.src}
            alt={intl.formatMessage({ id: "deviceScreen.alt" }, { name })}
            className={`max-h-full max-w-full touch-none select-none rounded-lg object-contain shadow-sm${inputEnabled ? " cursor-pointer" : ""}`}
            draggable={false}
            data-testid="device-screen-image"
            onPointerDown={onPointerDown}
            onPointerUp={onPointerUp}
            onPointerCancel={() => { gestureRef.current = null; }}
          />
        ) : <p className="text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "deviceScreen.status.waiting" })}</p>}
      </div>
    </div>
  );
}

/** Connect to a VNC server (specs/vnc-framebuffer-preview.md): opens a `vnc` device screen tab. */
function VncConnectForm({ tab, workspacePath, workspaceIdentity }: DeviceScreenSidePaneProps) {
  const { intl } = useOrvletIntl();
  const [host, setHost] = useState("");
  const [port, setPort] = useState(String(FRAMEBUFFER_DEFAULT_PORT));
  const normalizedHost = normalizeFramebufferHost(host);
  const portNumber = Number(port);
  const valid = normalizedHost !== null && Number.isInteger(portNumber) && portNumber >= 1 && portNumber <= 65_535;
  return (
    <form
      className="space-y-2 border-t border-border px-4 pb-3 pt-3"
      data-testid="vnc-connect-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!valid) return;
        const target = `${host.trim()}:${portNumber}`;
        requestOpenDeviceScreen({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          rootSessionId: tab.ownerTaskId,
          device: { platform: "vnc", id: target, name: target },
          replaceTabId: tab.id,
        });
      }}
    >
      <h3 className="text-ui-sm font-semibold text-foreground">{intl.formatMessage({ id: "framebuffer.form.title" })}</h3>
      <div className="flex gap-2">
        <Input
          aria-label={intl.formatMessage({ id: "framebuffer.form.host" })}
          placeholder={intl.formatMessage({ id: "framebuffer.form.hostPlaceholder" })}
          data-testid="vnc-host"
          value={host}
          onChange={(event) => setHost(event.target.value)}
          className="min-w-0 flex-1"
        />
        <Input
          aria-label={intl.formatMessage({ id: "framebuffer.form.port" })}
          data-testid="vnc-port"
          inputMode="numeric"
          value={port}
          onChange={(event) => setPort(event.target.value)}
          className="w-20"
        />
      </div>
      <p className="text-ui-xs text-foreground-subtlest">{intl.formatMessage({ id: "framebuffer.form.note" })}</p>
      <Button type="submit" size="xs" disabled={!valid} data-testid="vnc-connect">
        {intl.formatMessage({ id: "framebuffer.connect" })}
      </Button>
    </form>
  );
}

export const DeviceScreenSidePane = memo(function DeviceScreenSidePane(props: DeviceScreenSidePaneProps) {
  const documentVisible = useDocumentVisible();
  // Showing an iOS Simulator pane attaches it: a pending detach shutdown is cancelled (row 1808).
  const lifecyclePlatform = useOptionalPlatform();
  const { platform: tabPlatform, deviceId: tabDeviceId, ownerTaskId } = props.tab;
  useEffect(() => {
    if (props.visible && tabPlatform === "ios" && tabDeviceId) {
      reportSimulatorLifecycle(lifecyclePlatform, { kind: "attached", udid: tabDeviceId, sessionId: ownerTaskId });
    }
  }, [lifecyclePlatform, ownerTaskId, props.visible, tabDeviceId, tabPlatform]);
  const viewerKey = JSON.stringify([
    props.workspaceIdentity?.trim() || props.workspacePath, props.tab.ownerTaskId,
    props.tab.id, props.tab.platform, props.tab.deviceId,
  ]);
  if (props.tab.platform === "vnc" && props.tab.deviceId) {
    return <FramebufferViewer key={viewerKey} target={props.tab.deviceId} live={props.visible && documentVisible} />;
  }
  if (!props.tab.deviceId) return <DeviceList key={viewerKey} {...props} />;
  // An iOS Simulator on another machine (an `ssh:` id) has no native viewer: it is a view-only capture, like the Android pane.
  return props.tab.platform === "ios" && !props.tab.deviceId.startsWith("ssh:")
    ? <IosSimulatorScreenStream key={viewerKey} {...props} />
    : <DeviceViewer key={viewerKey} {...props} />;
});
