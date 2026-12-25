// VNC framebuffer viewer in the Device screen pane (specs/vnc-framebuffer-preview.md): Main owns the
// RFB connection; this component draws its rectangles on a canvas and sends pointer and key input.
import { memo, useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type WheelEvent } from "react";
import { MonitorIcon } from "lucide-react";
import { keysymForKey, type FramebufferErrorCode, type FramebufferEvent } from "@orvlet/shared/framebuffer";
import { mapDeviceScreenPoint } from "@orvlet/shared/mobile-devices";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";

type ViewerState =
  | { phase: "connecting" }
  | { phase: "password"; failed: boolean }
  | { phase: "live"; sessionId: string; name: string; width: number; height: number }
  | { phase: "closed"; message: string; code?: FramebufferErrorCode };

/** `host:port` of a device screen tab; IPv6 hosts are bracketed. */
export function parseFramebufferTarget(target: string): { host: string; port: number } | null {
  const match = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/u.exec(target.trim());
  if (!match) return null;
  const port = Number(match[2]);
  return port >= 1 && port <= 65_535 ? { host: match[1]!, port } : null;
}

const BUTTON_MASKS: Record<number, number> = { 0: 1, 1: 2, 2: 4 };

export const FramebufferViewer = memo(function FramebufferViewer({ target, live }: { target: string; live: boolean }) {
  const { intl } = useOrvletIntl();
  const framebuffer = useOptionalPlatform()?.framebuffer;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [state, setState] = useState<ViewerState>({ phase: "connecting" });
  const [password, setPassword] = useState("");
  const [attempt, setAttempt] = useState(0);
  const passwordRef = useRef<string | undefined>(undefined);
  const buttonsRef = useRef(0);
  const keysRef = useRef(new Set<number>());
  const pointerRef = useRef<{ x: number; y: number } | null>(null);
  const pendingMoveRef = useRef<{ x: number; y: number } | null>(null);
  const frameRef = useRef<number | null>(null);
  const sessionId = state.phase === "live" ? state.sessionId : null;

  // Only a committed target may retire its transient password.
  const passwordTargetRef = useRef(target);
  useEffect(() => {
    if (passwordTargetRef.current === target) return;
    passwordTargetRef.current = target;
    passwordRef.current = undefined;
    setPassword("");
  }, [target]);

  const releaseSessionInput = useCallback((inputSessionId: string | null) => {
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    frameRef.current = null;
    pendingMoveRef.current = null;
    if (framebuffer && inputSessionId) {
      if (buttonsRef.current && pointerRef.current) {
        framebuffer.pointer({ sessionId: inputSessionId, ...pointerRef.current, buttons: 0 });
      }
      for (const keysym of keysRef.current) framebuffer.key({ sessionId: inputSessionId, keysym, down: false });
    }
    buttonsRef.current = 0;
    keysRef.current.clear();
    pointerRef.current = null;
  }, [framebuffer]);

  // Connect (again) when the target or attempt changes; disconnect when the viewer goes away.
  useEffect(() => {
    const address = parseFramebufferTarget(target);
    if (!framebuffer || !address) return;
    let cancelled = false;
    let connected: string | null = null;
    setState({ phase: "connecting" });
    void framebuffer
      .connect({ host: address.host, port: address.port, ...(passwordRef.current ? { password: passwordRef.current } : {}) })
      .then((result) => {
        if (cancelled) {
          if (result.ok) void framebuffer.disconnect(result.sessionId).catch(() => undefined);
          return;
        }
        if (result.ok) {
          connected = result.sessionId;
          setState({ phase: "live", sessionId: result.sessionId, name: result.name, width: result.width, height: result.height });
          return;
        }
        if (result.code === "password_required" || result.code === "auth_failed") {
          setState({ phase: "password", failed: result.code === "auth_failed" });
          return;
        }
        setState({ phase: "closed", message: result.message, code: result.code });
      })
      .catch((error: unknown) => {
        if (!cancelled) setState({ phase: "closed", message: error instanceof Error ? error.message : String(error) });
      });
    return () => {
      cancelled = true;
      releaseSessionInput(connected);
      if (connected) void framebuffer.disconnect(connected).catch(() => undefined);
    };
  }, [framebuffer, target, attempt, releaseSessionInput]);

  const releaseInput = useCallback(() => releaseSessionInput(sessionId), [releaseSessionInput, sessionId]);
  useEffect(() => {
    if (!live) releaseInput();
    return releaseInput;
  }, [live, releaseInput]);

  // Draw rectangles; resize the canvas; show a close.
  useEffect(() => {
    if (!framebuffer || !sessionId) return;
    let disposed = false;
    const unsubscribe = framebuffer.onEvent((event: FramebufferEvent) => {
      if (disposed || event.sessionId !== sessionId) return;
      const canvas = canvasRef.current;
      if (event.kind === "closed") {
        setState({ phase: "closed", message: event.reason });
        return;
      }
      if (event.kind === "rects") {
        // Backpressure: Main sends the next frame only after this one is handled, drawn or not, so
        // the ack goes out even when drawing throws.
        try {
          const context = canvas?.getContext("2d");
          if (context) {
            for (const rect of event.rects) {
              if (rect.width === 0 || rect.height === 0) continue;
              const pixels = new Uint8ClampedArray(rect.data);
              context.putImageData(new ImageData(pixels, rect.width, rect.height), rect.x, rect.y);
            }
          }
        } finally {
          framebuffer.ack(sessionId, event.seq);
        }
        return;
      }
      if (!canvas) return;
      if (event.kind === "resize") {
        canvas.width = event.width;
        canvas.height = event.height;
        setState((current) => (current.phase === "live" && current.sessionId === sessionId ? { ...current, width: event.width, height: event.height } : current));
        return;
      }
    });
    // The first full update may have arrived before this subscription: ask for the whole screen.
    void framebuffer.refresh(sessionId).catch((error: unknown) => {
      if (!disposed) setState({ phase: "closed", message: error instanceof Error ? error.message : String(error) });
    });
    return () => { disposed = true; unsubscribe(); };
  }, [framebuffer, sessionId]);

  const toFramebuffer = useCallback((event: { clientX: number; clientY: number }) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const box = canvas.getBoundingClientRect();
    return mapDeviceScreenPoint(
      { x: event.clientX - box.left, y: event.clientY - box.top },
      { width: box.width, height: box.height },
      { width: canvas.width, height: canvas.height },
    );
  }, []);

  const sendPointer = useCallback(
    (point: { x: number; y: number }, buttons: number) => {
      if (framebuffer && sessionId && live) {
        pointerRef.current = point;
        framebuffer.pointer({ sessionId, x: point.x, y: point.y, buttons });
      }
    },
    [framebuffer, live, sessionId],
  );

  const onPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!framebuffer || !sessionId || !live) return;
    const point = toFramebuffer(event);
    if (!point) return;
    pendingMoveRef.current = point;
    if (frameRef.current !== null) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null;
      const next = pendingMoveRef.current;
      pendingMoveRef.current = null;
      if (next) sendPointer(next, buttonsRef.current);
    });
  };
  const onPointerButton = (event: PointerEvent<HTMLCanvasElement>, down: boolean) => {
    if (!framebuffer || !sessionId || !live) return;
    const point = toFramebuffer(event);
    const mask = BUTTON_MASKS[event.button] ?? 0;
    if (!point || !mask) return;
    if (down) {
      event.currentTarget.focus();
      event.currentTarget.setPointerCapture?.(event.pointerId);
    }
    event.preventDefault();
    buttonsRef.current = down ? buttonsRef.current | mask : buttonsRef.current & ~mask;
    sendPointer(point, buttonsRef.current);
  };
  const onWheel = (event: WheelEvent<HTMLCanvasElement>) => {
    const point = toFramebuffer(event);
    if (!point || event.deltaY === 0) return;
    const mask = event.deltaY < 0 ? 8 : 16;
    sendPointer(point, buttonsRef.current | mask);
    sendPointer(point, buttonsRef.current);
  };
  const onKey = (event: KeyboardEvent<HTMLCanvasElement>, down: boolean) => {
    // Control-Option-Escape hands focus back to the pane.
    if (down && event.key === "Escape" && event.ctrlKey && event.altKey) {
      event.currentTarget.blur();
      return;
    }
    const keysym = keysymForKey(event.key, event.code);
    if (keysym === null || !framebuffer || !sessionId || !live) return;
    event.preventDefault();
    if (down) keysRef.current.add(keysym);
    else keysRef.current.delete(keysym);
    framebuffer.key({ sessionId, keysym, down });
  };

  if (!framebuffer) {
    return <p className="p-4 text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "deviceScreen.unsupported" })}</p>;
  }
  const title = state.phase === "live" ? state.name : target;
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="framebuffer-viewer">
      <div className="flex shrink-0 items-center gap-2 px-4 pb-2 pt-3">
        <MonitorIcon className="size-4 shrink-0 text-foreground-subtle" />
        <h2 className="min-w-0 flex-1 truncate text-ui-base font-semibold text-foreground" title={target}>
          {title}
        </h2>
        {state.phase === "live" ? (
          <Button type="button" variant="ghost" size="xs" onClick={() => void framebuffer.disconnect(state.sessionId)}>
            {intl.formatMessage({ id: "framebuffer.disconnect" })}
          </Button>
        ) : null}
      </div>
      <p className="px-4 pb-2 text-ui-xs text-foreground-subtlest" data-testid="framebuffer-status">
        {state.phase === "live"
          ? intl.formatMessage({ id: "framebuffer.status.live" }, { target, width: String(state.width), height: String(state.height) })
          : state.phase === "connecting"
            ? intl.formatMessage({ id: "framebuffer.status.connecting" }, { target })
            : target}
      </p>
      {state.phase === "password" ? (
        <form
          className="space-y-2 px-4 pb-2"
          onSubmit={(event) => {
            event.preventDefault();
            passwordRef.current = password;
            setPassword("");
            setAttempt((value) => value + 1);
          }}
        >
          <p className="text-ui-sm text-foreground">
            {intl.formatMessage({ id: state.failed ? "framebuffer.password.failed" : "framebuffer.password.required" })}
          </p>
          <Input
            type="password"
            autoComplete="off"
            aria-label={intl.formatMessage({ id: "framebuffer.password.label" })}
            data-testid="framebuffer-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
          <Button type="submit" size="xs" disabled={password.length === 0}>
            {intl.formatMessage({ id: "framebuffer.connect" })}
          </Button>
        </form>
      ) : null}
      {state.phase === "closed" ? (
        <div className="space-y-2 px-4 pb-2">
          <p role="alert" className="text-ui-sm text-destructive">
            {intl.formatMessage({ id: "framebuffer.closed" }, { message: state.message })}
          </p>
          <Button type="button" size="xs" variant="outline" onClick={() => setAttempt((value) => value + 1)}>
            {intl.formatMessage({ id: "framebuffer.reconnect" })}
          </Button>
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4">
        {state.phase === "live" ? (
          <canvas
            ref={canvasRef}
            width={state.width}
            height={state.height}
            tabIndex={0}
            data-testid="framebuffer-canvas"
            aria-label={intl.formatMessage({ id: "framebuffer.canvas" }, { name: state.name })}
            className="max-h-full max-w-full touch-none rounded-md object-contain shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
            style={{ aspectRatio: `${state.width} / ${state.height}` }}
            onPointerMove={onPointerMove}
            onPointerDown={(event) => onPointerButton(event, true)}
            onPointerUp={(event) => onPointerButton(event, false)}
            onPointerCancel={releaseInput}
            onBlur={releaseInput}
            onContextMenu={(event) => event.preventDefault()}
            onWheel={onWheel}
            onKeyDown={(event) => onKey(event, true)}
            onKeyUp={(event) => onKey(event, false)}
          />
        ) : null}
      </div>
    </div>
  );
});
