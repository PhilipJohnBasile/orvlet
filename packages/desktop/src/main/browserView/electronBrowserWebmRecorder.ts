/* eslint-disable max-lines -- Electron capture authority, renderer message protocol, and document cleanup belong to the same recording transaction; splitting them would allow abort/close races on module state. */
import {
  BrowserWindow,
  MessageChannelMain,
  session,
  type MessagePortMain,
  type DownloadItem,
  type WebContents,
  type Session,
  type WebFrameMain,
} from "electron";
import { randomUUID } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  BrowserWebmRecorderFactory,
  BrowserWebmRecorderFactoryInput,
  BrowserWebmRecorderSession,
} from "./browserVideoRecorder.js";

const RECORDER_PORT_CHANNEL = "orvlet-browser-video-recorder:port";
const RECORDER_START_TIMEOUT_MS = 15_000;
const RECORDER_STOP_TIMEOUT_MS = 15_000;
const MAX_RETAINED_BYTES = 256 * 1024 * 1024;
const MAX_RETAINED_PARTS = 4096;

type RecorderRendererMessage =
  | { type: "ready" }
  | { type: "started"; mimeType?: unknown }
  | { type: "blob"; url?: unknown; size?: unknown; sequence?: unknown }
  | { type: "stopped" }
  | { type: "cancelled" }
  | { type: "diagnostic"; message?: unknown }
  | { type: "error"; message?: unknown };

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (error: unknown) => void;
  let done = false;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  // If a stage fails early, the deferred for a later stage will still be rejected; attach a catch early to ensure this stage is entered.
  // The promise would otherwise trigger an unhandled rejection; the actual await will receive the original rejection.
  void promise.catch(() => undefined);
  return {
    promise,
    resolve: (value) => {
      if (done) return;
      done = true;
      resolvePromise(value);
    },
    reject: (error) => {
      if (done) return;
      done = true;
      rejectPromise(error);
    },
  };
}

function recorderError(message: string): Error {
  return new Error(`Electron WebM recorder failed: ${message}`);
}

function abortError(): DOMException {
  return new DOMException("Browser recording cancelled", "AbortError");
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(recorderError(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function recorderHtml(): string {
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'">
  </head>
  <body>
    <script>
      (() => {
        const channel = ${JSON.stringify(RECORDER_PORT_CHANNEL)};
        let mediaRecorder = null;
        let mediaStream = null;
        let recordingStream = null;
        let sourceVideo = null;
        let recordingCanvas = null;
        let drawTimer = null;
        let chunks = [];
        let retainedBytes = 0;
        let blobUrl = null;
        let failed = false;
        let cancelling = false;

        const messageText = (error) => error instanceof Error ? error.message : String(error);
        const stopTracks = () => {
          for (const track of mediaStream?.getTracks?.() ?? []) track.stop();
          for (const track of recordingStream?.getTracks?.() ?? []) track.stop();
          mediaStream = null;
          recordingStream = null;
          if (drawTimer !== null) clearInterval(drawTimer);
          drawTimer = null;
          sourceVideo?.remove();
          recordingCanvas?.remove();
          sourceVideo = null;
          recordingCanvas = null;
        };

        window.addEventListener("message", (event) => {
          if (event.source !== window || event.data !== channel) return;
          const port = event.ports[0];
          if (!port) return;
          const clearBlobs = () => {
            chunks = [];
            retainedBytes = 0;
            if (blobUrl) URL.revokeObjectURL(blobUrl);
            blobUrl = null;
          };
          port.onmessage = async ({ data }) => {
            if (data?.type === "downloaded") {
              clearBlobs();
              port.postMessage({ type: "stopped" });
              return;
            }
            if (data?.type === "start") {
              try {
                const candidates = ["video/webm;codecs=vp8", "video/webm"];
                const mimeType = candidates.find((candidate) => MediaRecorder.isTypeSupported(candidate));
                if (!mimeType) throw new Error("Chromium does not support VP8 WebM MediaRecorder");
                const fps = Number(data.fps) || 25;
                const width = Number(data.width);
                const height = Number(data.height);
                if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
                  throw new Error("invalid recorder viewport");
                }
                mediaStream = await navigator.mediaDevices.getDisplayMedia({
                  video: { frameRate: fps },
                  audio: false,
                });
                const [videoTrack] = mediaStream.getVideoTracks();
                port.postMessage({
                  type: "diagnostic",
                  message: "track=" + JSON.stringify({
                    active: mediaStream.active,
                    muted: videoTrack?.muted,
                    readyState: videoTrack?.readyState,
                    settings: videoTrack?.getSettings?.(),
                  }),
                });
                videoTrack?.addEventListener("mute", () => port.postMessage({ type: "diagnostic", message: "track muted" }));
                videoTrack?.addEventListener("unmute", () => port.postMessage({ type: "diagnostic", message: "track unmuted" }));
                videoTrack?.addEventListener("ended", () => port.postMessage({ type: "diagnostic", message: "track ended" }));
                sourceVideo = document.createElement("video");
                sourceVideo.muted = true;
                sourceVideo.playsInline = true;
                sourceVideo.srcObject = mediaStream;
                sourceVideo.style.position = "fixed";
                sourceVideo.style.opacity = "0";
                document.body.append(sourceVideo);
                await sourceVideo.play();

                recordingCanvas = document.createElement("canvas");
                recordingCanvas.width = width;
                recordingCanvas.height = height;
                const context = recordingCanvas.getContext("2d", { alpha: false });
                if (!context) throw new Error("2D canvas recorder is unavailable");
                const drawFrame = () => context.drawImage(sourceVideo, 0, 0, width, height);
                drawFrame();
                drawTimer = setInterval(drawFrame, Math.max(1, Math.round(1000 / fps)));
                recordingStream = recordingCanvas.captureStream(fps);
                mediaRecorder = new MediaRecorder(recordingStream, { mimeType });
                mediaRecorder.addEventListener("dataavailable", (chunkEvent) => {
                  port.postMessage({ type: "diagnostic", message: "dataavailable bytes=" + chunkEvent.data?.size });
                  if (!chunkEvent.data || chunkEvent.data.size === 0) return;
                  if (cancelling || failed) return;
                  if (chunks.length >= ${MAX_RETAINED_PARTS} ||
                      chunkEvent.data.size > ${MAX_RETAINED_BYTES} - retainedBytes) {
                    failed = true;
                    clearBlobs();
                    port.postMessage({ type: "error", message: "Encoded recording exceeds the 256 MiB or 4096 part retention limit" });
                    if (mediaRecorder.state !== "inactive") mediaRecorder.stop();
                    stopTracks();
                    return;
                  }
                  retainedBytes += chunkEvent.data.size;
                  chunks.push(chunkEvent.data);
                });
                mediaRecorder.addEventListener("error", (recorderEvent) => {
                  port.postMessage({
                    type: "error",
                    message: messageText(recorderEvent.error ?? "MediaRecorder error"),
                  });
                });
                mediaRecorder.addEventListener("stop", async () => {
                  try {
                    if (cancelling || failed) {
                      clearBlobs();
                      port.postMessage({ type: "cancelled" });
                    } else {
                      if (!retainedBytes) throw new Error("MediaRecorder produced no encoded bytes");
                      const blob = new Blob(chunks, { type: "video/webm" });
                      chunks = [];
                      blobUrl = URL.createObjectURL(blob);
                      port.postMessage({ type: "blob", url: blobUrl, size: blob.size, sequence: 0 });
                    }
                  } catch (error) {
                    port.postMessage({ type: "error", message: messageText(error) });
                  } finally {
                    stopTracks();
                  }
                }, { once: true });
                mediaRecorder.start(1000);
                port.postMessage({ type: "started", mimeType: mediaRecorder.mimeType || mimeType });
              } catch (error) {
                stopTracks();
                port.postMessage({ type: "error", message: messageText(error) });
              }
              return;
            }
            if (data?.type === "stop") {
              if (mediaRecorder?.state === "recording" || mediaRecorder?.state === "paused") {
                mediaRecorder.stop();
              } else {
                port.postMessage({ type: "error", message: "MediaRecorder is not recording" });
              }
              return;
            }
            if (data?.type === "cancel") {
              cancelling = true;
              clearBlobs();
              if (mediaRecorder?.state === "recording" || mediaRecorder?.state === "paused") {
                mediaRecorder.stop();
              } else {
                stopTracks();
                port.postMessage({ type: "cancelled" });
              }
            }
          };
          port.start();
          port.postMessage({ type: "ready" });
        }, { once: true });
      })();
    </script>
  </body>
</html>`;
}

function asTargetFrame(value: unknown): WebFrameMain {
  const frame = value as WebFrameMain | undefined;
  if (!frame || typeof frame.isDestroyed !== "function" || frame.isDestroyed() || frame.detached) {
    throw recorderError("target WebFrameMain is unavailable");
  }
  return frame;
}

function rejectClosedRecorderDownload(event: Electron.Event): void {
  event.preventDefault();
}

function closePort(port: MessagePortMain): void {
  try {
    port.close();
  } catch {
    // A destroyed renderer may already have closed its port.
  }
}

function closeWindow(window: BrowserWindow): void {
  if (!window.isDestroyed()) window.destroy();
}

function clearDisplayMediaHandler(recorderSession: Session): void {
  try {
    recorderSession.setDisplayMediaRequestHandler(null);
  } catch {
    // The private session may already be destroyed.
  }
}

/** Main owns the private recorder window, download admission and exclusive output transaction. */
export async function createElectronBrowserWebmRecorder(
  input: BrowserWebmRecorderFactoryInput,
  debug?: (message: string) => void,
): Promise<BrowserWebmRecorderSession> {
  if (input.signal.aborted) throw abortError();
  const targetFrame = asTargetFrame(input.targetFrame);
  await mkdir(dirname(input.outputPath), { recursive: true });
  const transaction = await mkdtemp(join(dirname(input.outputPath), ".browser-video-"));
  let setupSession: Session | undefined;
  let setupWindow: BrowserWindow | undefined;
  let setupMainPort: MessagePortMain | undefined;
  let setupRendererPort: MessagePortMain | undefined;
  try {
  const recorderDocumentPath = join(transaction, "recorder.html");
  const downloadPath = join(transaction, "recording.webm");
  const recorderSession = setupSession = session.fromPartition(`orvlet-browser-video-recorder-${randomUUID()}`);
  const recorderWindow = setupWindow = new BrowserWindow({
    show: false,
    width: Math.max(1, input.viewport.width),
    height: Math.max(1, input.viewport.height),
    webPreferences: {
      session: recorderSession,
      preload: join(import.meta.dirname, "../preload/browserVideoRecorder.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      webSecurity: true,
    },
  });
  recorderWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const { port1: mainPort, port2: rendererPort } = new MessageChannelMain();
  setupMainPort = mainPort;
  setupRendererPort = rendererPort;
  const ready = deferred<void>();
  const started = deferred<void>();
  const stopped = deferred<void>();
  let closed = false;
  let stopping = false;
  let failure: Error | undefined;
  let cleanupPromise: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;
  let pending: { url: string; size: number } | undefined;
  let accepted = false;
  let downloaded = false;
  let activeItem: DownloadItem | undefined;
  let downloadWork: Promise<void> = Promise.resolve();
  let published = false;
  let committed = false;

  const fail = (error: unknown): void => {
    failure ??= error instanceof Error ? error : recorderError(String(error));
    ready.reject(failure);
    started.reject(failure);
    stopped.reject(failure);
    void cleanup(true).catch(() => undefined);
  };
  const onDownload = (event: Electron.Event, item: DownloadItem, owner: WebContents): void => {
    const descriptor = pending;
    // This private session has one permitted document and one admitted download, ever.
    if (
      closed ||
      !descriptor ||
      activeItem ||
      owner !== recorderWindow.webContents ||
      item.getURL() !== descriptor.url ||
      item.getMimeType() !== "video/webm" ||
      item.getURLChain().some((url) => url !== descriptor.url)
    ) {
      event.preventDefault();
      if (!closed) fail(recorderError("unadmitted recorder download"));
      return;
    }
    pending = undefined;
    activeItem = item;
    item.setSavePath(downloadPath);
    item.on("updated", () => {
      if (item.getReceivedBytes() > descriptor.size) {
        item.cancel();
        fail(recorderError("download exceeds admitted Blob size"));
      }
    });
    item.once("done", (_event, state) => {
      activeItem = undefined;
      if (closed) return;
      downloadWork = (async () => {
        if (state !== "completed") throw recorderError(`Blob download ${state}`);
        const result = await stat(downloadPath);
        if (closed) return;
        if (!result.isFile() || result.size !== descriptor.size) {
          throw recorderError("download length differs from admitted Blob size");
        }
        await chmod(downloadPath, 0o600);
        downloaded = true;
        if (!closed) mainPort.postMessage({ type: "downloaded", sequence: 0 });
      })();
      void downloadWork.catch(fail);
    });
  };
  recorderSession.on("will-download", onDownload);

  const onPortMessage = (event: Electron.MessageEvent): void => {
    if (closed) return;
    const message = event.data as RecorderRendererMessage | undefined;
    if (!message || typeof message.type !== "string") {
      fail(recorderError("invalid recorder message"));
      return;
    }
    if (message.type === "ready") {
      ready.resolve();
      return;
    }
    if (message.type === "started") {
      if (message.mimeType !== "video/webm;codecs=vp8" && message.mimeType !== "video/webm") {
        fail(recorderError("unexpected MediaRecorder MIME type"));
      } else started.resolve();
      return;
    }
    if (message.type === "blob") {
      if (
        !stopping ||
        accepted ||
        message.sequence !== 0 ||
        typeof message.url !== "string" ||
        !/^blob:file:\/\/\/[a-f0-9-]{36}$/.test(message.url) ||
        !Number.isSafeInteger(message.size) ||
        typeof message.size !== "number" ||
        message.size <= 0 ||
        message.size > MAX_RETAINED_BYTES
      ) {
        fail(recorderError("invalid or stale recorder Blob descriptor"));
        return;
      }
      accepted = true;
      pending = { url: message.url, size: message.size };
      try {
        recorderWindow.webContents.downloadURL(message.url);
      } catch (error) {
        fail(error);
      }
      return;
    }
    if (message.type === "stopped") {
      if (!downloaded || pending || activeItem)
        fail(recorderError("stop before Blob download completion"));
      else stopped.resolve();
      return;
    }
    if (message.type === "error") {
      fail(recorderError(typeof message.message === "string" ? message.message : "unknown error"));
      return;
    }
    if (message.type === "diagnostic")
      debug?.(`[browser-recording] ${String(message.message ?? "")}`);
  };
  mainPort.on("message", onPortMessage);
  mainPort.on("close", () => {
    if (!closed) fail(recorderError("recorder MessagePort closed unexpectedly"));
  });
  mainPort.start();
  const onRendererGone = (): void => {
    if (!closed) fail(recorderError("recorder renderer exited"));
  };
  recorderWindow.webContents.on("render-process-gone", onRendererGone);
  recorderWindow.on("closed", onRendererGone);

  function cleanup(cancel: boolean): Promise<void> {
    if (cleanupPromise) return cleanupPromise;
    closed = true;
    pending = undefined;
    input.signal.removeEventListener("abort", onAbort);
    if (cancel) {
      try {
        mainPort.postMessage({ type: "cancel" });
      } catch {
        /* Port may already be closed. */
      }
      activeItem?.cancel();
    }
    cleanupPromise = (async () => {
      await downloadWork.catch(() => undefined);
      mainPort.removeListener("message", onPortMessage);
      closePort(mainPort);
      closePort(rendererPort);
      clearDisplayMediaHandler(recorderSession);
      if (!recorderWindow.isDestroyed())
        recorderWindow.webContents.removeListener("render-process-gone", onRendererGone);
      recorderWindow.removeListener("closed", onRendererGone);
      // A downloadURL already queued in Chromium can arrive after window destruction.
      // Leave a stateless rejection handler on this private session, retaining no recording state.
      recorderSession.removeListener("will-download", onDownload);
      recorderSession.on("will-download", rejectClosedRecorderDownload);
      closeWindow(recorderWindow);
      if (published && !committed) await rm(input.outputPath, { force: true });
      await rm(transaction, { recursive: true, force: true });
    })();
    return cleanupPromise;
  }
  const onAbort = (): void => fail(abortError());
  input.signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (input.signal.aborted) throw abortError();
    await writeFile(recorderDocumentPath, recorderHtml(), {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    recorderSession.setDisplayMediaRequestHandler((request, callback) => {
      if (
        closed ||
        request.frame !== recorderWindow.webContents.mainFrame ||
        !request.videoRequested ||
        request.audioRequested ||
        targetFrame.isDestroyed() ||
        targetFrame.detached
      ) {
        callback({});
      } else callback({ video: targetFrame });
    });
    await recorderWindow.loadFile(recorderDocumentPath);
    await rm(recorderDocumentPath, { force: true });
    if (closed) throw failure ?? abortError();
    recorderWindow.webContents.postMessage(RECORDER_PORT_CHANNEL, null, [rendererPort]);
    await withTimeout(
      ready.promise,
      RECORDER_START_TIMEOUT_MS,
      "recorder renderer did not become ready",
    );
    mainPort.postMessage({
      type: "start",
      fps: input.fps,
      width: input.viewport.width,
      height: input.viewport.height,
    });
    await withTimeout(started.promise, RECORDER_START_TIMEOUT_MS, "MediaRecorder did not start");
  } catch (error) {
    fail(error);
    await cleanup(true);
    throw error;
  }
  return {
    stop: () => {
      if (stopPromise) return stopPromise;
      if (closed) return Promise.reject(failure ?? recorderError("recorder is already closed"));
      stopping = true;
      stopPromise = (async () => {
        try {
          mainPort.postMessage({ type: "stop" });
          await withTimeout(
            stopped.promise,
            RECORDER_STOP_TIMEOUT_MS,
            "MediaRecorder or Blob download did not stop",
          );
          await downloadWork;
          if (closed || input.signal.aborted) throw failure ?? abortError();
          // A hard link publishes exactly these bytes without read/append or overwriting user data.
          await link(downloadPath, input.outputPath);
          published = true;
          if (closed || input.signal.aborted) {
            await rm(input.outputPath, { force: true });
            published = false;
            throw failure ?? abortError();
          }
          committed = true;
        } finally {
          await cleanup(true);
        }
      })();
      return stopPromise;
    },
    cancel: async () => {
      if (!committed) {
        failure ??= abortError();
        stopped.reject(failure);
      }
      await cleanup(true);
      await stopPromise?.catch(() => undefined);
    },
  };
  } catch (error) {
    // Setup can fail before the recording transaction's normal cleanup exists.
    if (setupMainPort) closePort(setupMainPort);
    if (setupRendererPort) closePort(setupRendererPort);
    if (setupSession) {
      clearDisplayMediaHandler(setupSession);
      setupSession.removeAllListeners("will-download");
      setupSession.on("will-download", rejectClosedRecorderDownload);
    }
    if (setupWindow) closeWindow(setupWindow);
    await rm(transaction, { recursive: true, force: true });
    throw error;
  }
}

export const defaultElectronBrowserWebmRecorder: BrowserWebmRecorderFactory =
  createElectronBrowserWebmRecorder;
