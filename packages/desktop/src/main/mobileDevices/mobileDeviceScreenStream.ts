/** Main-owned iOS Simulator window streams. No task/session state or Electron imports. */
/* eslint-disable max-lines -- Helper protocol, per-window ownership and serialized input form one temporary stream owner. */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import {
  isMobileDeviceScreenStreamFrame,
  readPngSize,
  validateMobileDeviceScreenStreamStart,
  MOBILE_DEVICE_SCREEN_FRAME_MAX_BYTES,
  type MobileDeviceScreenDevice,
  type MobileDeviceScreenInputRequest,
  type MobileDeviceScreenInputResult,
  type MobileDeviceScreenStreamEvent,
  type MobileDeviceScreenStreamFrame,
  type MobileDeviceScreenStreamResult,
  type MobileDeviceScreenStreamStartRequest,
  validateMobileDeviceScreenInput,
} from "@orvlet/shared/mobile-devices";
import {
  captureSimulatorScreenshot,
  type MobileDeviceToolLocations,
} from "@orvlet/shared/mobile-devices-node";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";

const CAPTURE_TIMEOUT_MS = 10_000;
const CAPTURE_MAX_BYTES = 16 * 1024 * 1024;
const VIEWER_START_TIMEOUT_MS = 8_000;
const VIEWER_REQUEST_TIMEOUT_MS = 5_000;
const VIEWER_STOP_TIMEOUT_MS = 2_000;
const VIEWER_MAX_LINE_BYTES = Math.ceil((MOBILE_DEVICE_SCREEN_FRAME_MAX_BYTES * 4) / 3) + 64 * 1024;

export interface MobileDeviceScreenStreamManager {
  startStream(
    request: unknown,
    ownerId: number,
    onEvent: (event: MobileDeviceScreenStreamEvent) => void,
  ): Promise<MobileDeviceScreenStreamResult>;
  stopStream(streamId: unknown, ownerId: number): Promise<void>;
  sendInput(request: unknown, ownerId: number | undefined): Promise<MobileDeviceScreenInputResult>;
  dispose(): Promise<void>;
}

interface NativeViewerOptions {
  viewerPath?: string;
  /** Test seam. */
  spawnViewer?: (file: string) => ChildProcessWithoutNullStreams;
  getTools(): Promise<MobileDeviceToolLocations>;
  listIos(found: MobileDeviceToolLocations): Promise<MobileDeviceScreenDevice[]>;
}

class NativeViewerError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "NativeViewerError";
  }
}

interface PendingViewerRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface ViewerSession extends MobileDeviceScreenStreamStartRequest {
  ownerId: number;
  child: ChildProcessWithoutNullStreams;
  onEvent(event: MobileDeviceScreenStreamEvent): void;
  ready: Promise<void>;
  resolveReady(): void;
  rejectReady(error: Error): void;
  readySettled: boolean;
  exited: Promise<void>;
  pending: Map<number, PendingViewerRequest>;
  nextRequestId: number;
  latestSequence: number;
  buffer: Buffer;
  stopping?: Promise<void>;
  inputQueue: Promise<unknown>;
}

async function isExecutableFile(path: string | undefined): Promise<boolean> {
  if (!path) return false;
  try {
    await access(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function viewerFailure(error: unknown): { ok: false; code: string; message: string } {
  if (error instanceof NativeViewerError) return { ok: false, code: error.code, message: error.message };
  return {
    ok: false,
    code: "viewer_unavailable",
    message: error instanceof Error ? error.message : "The Simulator viewer helper is unavailable.",
  };
}

function viewerRequestError(value: unknown): NativeViewerError {
  if (!value || typeof value !== "object") return new NativeViewerError("viewer_unavailable", "The Simulator viewer returned an invalid response.");
  const record = value as Record<string, unknown>;
  const error = (record.error ?? {}) as Record<string, unknown>;
  return new NativeViewerError(
    typeof error.code === "string" ? error.code : "viewer_unavailable",
    typeof error.message === "string" ? error.message : "The Simulator viewer request failed.",
  );
}

export function createMobileDeviceScreenStreamManager(options: NativeViewerOptions): MobileDeviceScreenStreamManager {
  const streams = new Map<string, ViewerSession>();

  const reportStreamError = (session: ViewerSession, error: NativeViewerError): void => {
    const active = streams.get(session.streamId) === session;
    if (active) {
      streams.delete(session.streamId);
      try {
        session.onEvent({ type: "error", streamId: session.streamId, code: error.code, message: error.message });
      } catch {
        // A destroyed renderer cannot receive an event; stop its stream below.
      }
    }
    if (!session.readySettled) {
      session.readySettled = true;
      session.rejectReady(error);
    }
    for (const pending of session.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    session.pending.clear();
    void stopSession(session, false);
  };

  function handleViewerLine(session: ViewerSession, line: Buffer): void {
    if (line.length === 0) return;
    let message: unknown;
    try {
      message = JSON.parse(line.toString("utf8"));
    } catch {
      reportStreamError(session, new NativeViewerError("invalid_response", "The Simulator viewer sent malformed data."));
      return;
    }
    if (!message || typeof message !== "object") return;
    const record = message as Record<string, unknown>;
    if (record.type === "ready") {
      if (record.protocolVersion !== 1) {
        session.readySettled = true;
        session.rejectReady(new NativeViewerError("protocol_mismatch", "The Simulator viewer helper uses an unsupported protocol."));
      } else if (!session.readySettled) {
        session.readySettled = true;
        session.resolveReady();
      }
      return;
    }
    if (record.type === "frame") {
      if (!isMobileDeviceScreenStreamFrame(record) || record.streamId !== session.streamId) {
        reportStreamError(session, new NativeViewerError("invalid_frame", "The Simulator viewer sent an invalid frame."));
        return;
      }
      if (streams.get(session.streamId) !== session) return;
      if (record.sequence <= session.latestSequence) return;
      session.latestSequence = record.sequence;
      const frame: MobileDeviceScreenStreamFrame = {
        streamId: record.streamId,
        sequence: record.sequence,
        mimeType: "image/jpeg",
        data: record.data,
        width: record.width,
        height: record.height,
        capturedAt: record.capturedAt,
        ...(record.targetFps !== undefined ? { targetFps: record.targetFps } : {}),
        ...(record.cadenceReason !== undefined ? { cadenceReason: record.cadenceReason } : {}),
      };
      try {
        session.onEvent({ type: "frame", frame });
      } catch {
        void stopSession(session, false);
      }
      return;
    }
    if (record.type === "failure") {
      if (record.streamId !== session.streamId || streams.get(session.streamId) !== session) return;
      reportStreamError(
        session,
        new NativeViewerError(
          typeof record.code === "string" ? record.code : "capture_failed",
          typeof record.message === "string" ? record.message : "The Simulator screen stream stopped.",
        ),
      );
      return;
    }
    if (record.type !== "response" || typeof record.id !== "number") return;
    const pending = session.pending.get(record.id);
    if (!pending) return;
    session.pending.delete(record.id);
    clearTimeout(pending.timer);
    if (record.ok === true) pending.resolve(record.result);
    else pending.reject(viewerRequestError(record));
  }

  function attachViewerProcess(session: ViewerSession): void {
    session.child.stdout.on("data", (chunk: Buffer) => {
      session.buffer = Buffer.concat([session.buffer, chunk]);
      while (true) {
        const newline = session.buffer.indexOf(10);
        if (newline < 0) break;
        if (newline > VIEWER_MAX_LINE_BYTES) {
          reportStreamError(session, new NativeViewerError("response_too_large", "The Simulator viewer frame exceeded its size limit."));
          return;
        }
        const line = session.buffer.subarray(0, newline);
        session.buffer = session.buffer.subarray(newline + 1);
        handleViewerLine(session, line);
      }
      if (session.buffer.length > VIEWER_MAX_LINE_BYTES) {
        reportStreamError(session, new NativeViewerError("response_too_large", "The Simulator viewer frame exceeded its size limit."));
      }
    });
    session.child.stderr.on("data", () => {
      // Native stderr is drained but never copied into logs because it may contain window metadata.
    });
    session.child.stdin.on("error", () => undefined);
    session.child.on("error", (error) => {
      session.readySettled = true;
      session.rejectReady(new NativeViewerError("viewer_unavailable", error.message));
      reportStreamError(session, new NativeViewerError("viewer_unavailable", "The Simulator viewer helper could not start."));
    });
    session.child.on("exit", () => {
      if (!session.readySettled) {
        session.readySettled = true;
        session.rejectReady(new NativeViewerError("viewer_unavailable", "The Simulator viewer helper exited before starting."));
      }
      if (streams.get(session.streamId) === session) {
        reportStreamError(session, new NativeViewerError("viewer_exited", "The Simulator screen stream ended."));
      }
    });
  }

  function createViewerSession(
    request: MobileDeviceScreenStreamStartRequest,
    ownerId: number,
    onEvent: (event: MobileDeviceScreenStreamEvent) => void,
  ): ViewerSession {
    if (!options.viewerPath) throw new NativeViewerError("viewer_unavailable", "The iOS Simulator viewer helper is not installed.");
    const launch = wrapWithParentDeathWatchdog(options.viewerPath, [], { platform: process.platform });
    const child = options.spawnViewer
      ? options.spawnViewer(options.viewerPath)
      : spawn(launch.file, [...launch.args], {
          detached: launch.wrapped,
          env: {
            PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
            LANG: process.env.LANG ?? "en_US.UTF-8",
            ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
          },
          stdio: (launch.wrapped
            ? withParentDeathWatchdogStdio(["pipe", "pipe", "pipe"])
            : ["pipe", "pipe", "pipe"]) as ["pipe", "pipe", "pipe"],
        });
    if (!options.spawnViewer && launch.wrapped) attachParentDeathWatchdog(child);
    let resolveReady = () => {};
    let rejectReady = (_error: Error) => {};
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    void ready.catch(() => undefined);
    const exited = new Promise<void>((resolve) => {
      child.once("exit", resolve);
      child.once("error", resolve);
    });
    const session: ViewerSession = {
      ...request,
      ownerId,
      child,
      onEvent,
      ready,
      resolveReady,
      rejectReady,
      readySettled: false,
      exited,
      pending: new Map(),
      nextRequestId: 1,
      latestSequence: 0,
      buffer: Buffer.alloc(0),
      inputQueue: Promise.resolve(),
    };
    attachViewerProcess(session);
    return session;
  }

  function requestViewer(session: ViewerSession, method: string, params: Record<string, unknown>, timeoutMs = VIEWER_REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (session.child.exitCode !== null || session.child.signalCode !== null) {
      return Promise.reject(new NativeViewerError("viewer_exited", "The Simulator viewer helper exited."));
    }
    return new Promise((resolve, reject) => {
      const id = session.nextRequestId++;
      const timer = setTimeout(() => {
        session.pending.delete(id);
        reject(new NativeViewerError("timeout", "The Simulator viewer request timed out."));
      }, timeoutMs);
      session.pending.set(id, { resolve, reject, timer });
      session.child.stdin.write(JSON.stringify({ id, method, params }) + "\n", (error) => {
        if (!error) return;
        const pending = session.pending.get(id);
        if (!pending) return;
        session.pending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(new NativeViewerError("viewer_exited", "The Simulator viewer helper closed its input."));
      });
    });
  }

  async function stopSession(session: ViewerSession, sendStop: boolean): Promise<void> {
    if (session.stopping) return session.stopping;
    session.stopping = (async () => {
      if (streams.get(session.streamId) === session) streams.delete(session.streamId);
      if (sendStop && session.child.exitCode === null && session.child.signalCode === null && session.readySettled) {
        try {
          await requestViewer(session, "stop", {}, VIEWER_STOP_TIMEOUT_MS);
        } catch {
          // SIGTERM below owns cleanup if the helper cannot acknowledge a normal stop.
        }
      }
      if (session.child.exitCode === null && session.child.signalCode === null) {
        session.child.kill("SIGTERM");
        const timer = setTimeout(() => {
          if (session.child.exitCode === null && session.child.signalCode === null) session.child.kill("SIGKILL");
        }, VIEWER_STOP_TIMEOUT_MS);
        let grace: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([session.exited, new Promise<void>((resolve) => (grace = setTimeout(resolve, VIEWER_STOP_TIMEOUT_MS + 500)))]);
        clearTimeout(grace);
        clearTimeout(timer);
      }
      for (const pending of session.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new NativeViewerError("viewer_stopped", "The Simulator screen stream stopped."));
      }
      session.pending.clear();
    })();
    return session.stopping;
  }

  async function startStream(
    rawRequest: unknown,
    ownerId: number,
    onEvent: (event: MobileDeviceScreenStreamEvent) => void,
  ): Promise<MobileDeviceScreenStreamResult> {
    if (process.platform !== "darwin") return { ok: false, code: "not_supported", message: "iOS Simulator streaming is available on macOS only." };
    const validated = validateMobileDeviceScreenStreamStart(rawRequest);
    if (!validated.ok) return validated;
    const request = validated.request;
    if (streams.has(request.streamId)) return { ok: false, code: "stream_exists", message: "That Simulator screen stream is already active." };

    const found = await options.getTools();
    if (!found.simctl) return { ok: false, code: "not_available", message: "simctl was not found." };
    const device = (await options.listIos(found)).find((candidate) => candidate.id.toUpperCase() === request.deviceId);
    if (!device) return { ok: false, code: "device_not_running", message: "The selected iOS Simulator is not booted." };
    // The helper is optional (specs/ios-simulator-stream.md, "Helper location"); the test seam
    // supplies its own process.
    if (!options.spawnViewer && !(await isExecutableFile(options.viewerPath))) {
      return viewerFailure(new NativeViewerError("viewer_unavailable", "The iOS Simulator viewer helper is not installed."));
    }
    const shot = await captureSimulatorScreenshot(found.simctl, request.deviceId, "png", {
      timeoutMs: CAPTURE_TIMEOUT_MS,
      maxBytes: CAPTURE_MAX_BYTES,
    });
    if (!shot.ok) {
      return {
        ok: false,
        code: shot.code,
        message: shot.command?.timedOut ? "The simulator display-size check timed out." : shot.command?.stderr.trim().slice(-500) || shot.message,
      };
    }
    const size = readPngSize(shot.data);
    if (!size) return { ok: false, code: "capture_failed", message: "simctl did not return a valid simulator screenshot." };

    let session: ViewerSession;
    try {
      session = createViewerSession(request, ownerId, onEvent);
    } catch (error) {
      return viewerFailure(error);
    }
    streams.set(session.streamId, session);
    try {
      let startTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        session.ready,
        new Promise<never>((_, reject) => {
          startTimer = setTimeout(
            () => reject(new NativeViewerError("timeout", "The Simulator viewer helper did not become ready.")),
            VIEWER_START_TIMEOUT_MS,
          );
        }),
      ]).finally(() => clearTimeout(startTimer));
      const result = await requestViewer(session, "start", {
        streamId: request.streamId,
        deviceId: request.deviceId,
        deviceName: device.name,
        displayWidth: size.width,
        displayHeight: size.height,
      });
      if (!result || typeof result !== "object") throw new NativeViewerError("invalid_response", "The Simulator viewer returned an invalid start response.");
      const record = result as Record<string, unknown>;
      if (
        record.streamId !== request.streamId ||
        typeof record.width !== "number" || !Number.isInteger(record.width) || record.width <= 0 || record.width > 1280 ||
        typeof record.height !== "number" || !Number.isInteger(record.height) || record.height <= 0 || record.height > 1280 ||
        typeof record.inputAvailable !== "boolean"
      ) {
        throw new NativeViewerError("invalid_response", "The Simulator viewer returned invalid stream details.");
      }
      if (streams.get(session.streamId) !== session) throw new NativeViewerError("viewer_stopped", "The Simulator screen stream ended while starting.");
      return {
        ok: true,
        width: record.width,
        height: record.height,
        inputAvailable: record.inputAvailable,
        ...(typeof record.inputUnavailableReason === "string" ? { inputUnavailableReason: record.inputUnavailableReason } : {}),
      };
    } catch (error) {
      await stopSession(session, false);
      return viewerFailure(error);
    }
  }

  async function stopStream(streamId: unknown, ownerId: number): Promise<void> {
    if (typeof streamId !== "string") return;
    const session = streams.get(streamId);
    if (!session || session.ownerId !== ownerId) return;
    await session.inputQueue.catch(() => undefined);
    await stopSession(session, true);
  }

  async function sendInput(rawRequest: unknown, ownerId: number | undefined): Promise<MobileDeviceScreenInputResult> {
    const validated = validateMobileDeviceScreenInput(rawRequest);
    if (!validated.ok) return validated;
    if (validated.request.platform !== "ios") return { ok: false, code: "invalid_request", message: "Simulator input must be a tap or swipe." };
    if (ownerId === undefined) return { ok: false, code: "invalid_request", message: "Simulator input must come from its owning window." };
    const inputRequest = validated.request as Extract<MobileDeviceScreenInputRequest, { platform: "ios" }>;
    const session = streams.get(inputRequest.streamId);
    if (!session || session.ownerId !== ownerId || session.deviceId !== inputRequest.deviceId) {
      return { ok: false, code: "stale_stream", message: "The selected Simulator screen stream is no longer active in this window." };
    }
    const nativeInput = {
      streamId: inputRequest.streamId,
      frameSequence: inputRequest.frameSequence,
      kind: inputRequest.input.kind,
      x: inputRequest.input.x,
      y: inputRequest.input.y,
      ...(inputRequest.input.kind === "swipe"
        ? { toX: inputRequest.input.toX, toY: inputRequest.input.toY, durationMs: inputRequest.input.durationMs }
        : {}),
    };
    const send = session.inputQueue.catch(() => undefined).then(() => requestViewer(session, "input", nativeInput));
    session.inputQueue = send.then(() => undefined, () => undefined);
    try {
      await send;
      return { ok: true };
    } catch (error) {
      return viewerFailure(error);
    }
  }

  async function dispose(): Promise<void> {
    await Promise.all([...streams.values()].map((session) => stopSession(session, true)));
  }

  return { startStream, stopStream, sendInput, dispose };
}
