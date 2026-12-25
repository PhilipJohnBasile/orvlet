// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Main-owned offscreen sandboxed Chromium/Electron preview renderer for `html_preview`
// (specs/visual-replies.md, WS-1C). Runs inside `ARTIFACT_PARTITION` (opaque/no-network, blackhole
// proxy, WebRTC disabled, default-deny permissions, memory-only mount) and returns PNG, measured
// contentHeight, capturedHeight, and bounded console diagnostics.

import { BrowserWindow } from "electron";
import { ARTIFACT_PARTITION } from "@orvlet/shared/artifacts";
import {
  VISUAL_REPLY_MAX_HEIGHT,
  VISUAL_REPLY_PREVIEW_MAX_CAPTURE_HEIGHT,
  clampVisualReplyPreviewWidth,
  defaultVisualReplyTheme,
  findViewportHeightViolation,
  formatVisualReplyConsoleMessages,
  injectVisualReplyThemeHead,
  type HtmlPreviewRenderPayload,
  type VisualReplyAppearance,
} from "@orvlet/shared/visual-replies";
import type { ArtifactMountStore } from "./artifactMountStore.js";

const INITIAL_VIEWPORT_HEIGHT = 800;
const PREVIEW_LOAD_TIMEOUT_MS = 20_000;
const MAX_CONCURRENT_PREVIEWS = 2;

const SETTLE_SCRIPT =
  "document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))";
const MEASURE_HEIGHT_SCRIPT =
  "(() => { const root = document.documentElement; const rectHeight = root.getBoundingClientRect().height; return root.scrollHeight > root.clientHeight ? root.scrollHeight : rectHeight; })()";

export interface VisualReplyPreviewInput {
  html: string;
  width?: number;
  appearance?: VisualReplyAppearance;
}

export interface VisualReplyPreviewService {
  preview(input: VisualReplyPreviewInput): Promise<HtmlPreviewRenderPayload>;
}

function createConcurrencyGate(limit: number) {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async <T>(run: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    active += 1;
    try {
      return await run();
    } finally {
      active -= 1;
      waiters.shift()?.();
    }
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function extractConsoleEvent(args: readonly unknown[]): { level: string | number; text: string } | null {
  const first = args[0];
  if (first && typeof first === "object" && "message" in first) {
    const record = first as { level?: unknown; message?: unknown };
    if (typeof record.message === "string") {
      return {
        level: typeof record.level === "string" || typeof record.level === "number" ? record.level : "log",
        text: record.message,
      };
    }
  }
  const level = args[1];
  const message = args[2];
  if (typeof message === "string") {
    return {
      level: typeof level === "string" || typeof level === "number" ? level : "log",
      text: message,
    };
  }
  return null;
}

export function createVisualReplyPreviewService(options: {
  store: ArtifactMountStore;
  logger: { warn: (message: string) => void };
}): VisualReplyPreviewService {
  const withPermit = createConcurrencyGate(MAX_CONCURRENT_PREVIEWS);

  return {
    async preview(input: VisualReplyPreviewInput): Promise<HtmlPreviewRenderPayload> {
      const violation = findViewportHeightViolation(input.html);
      if (violation) {
        throw new Error(violation.message);
      }
      const width = clampVisualReplyPreviewWidth(input.width);
      const appearance: VisualReplyAppearance = input.appearance === "light" ? "light" : "dark";
      const themedHtml = injectVisualReplyThemeHead(input.html, defaultVisualReplyTheme(appearance));

      return withPermit(async () => {
        const mounted = await options.store.mountVisualReplyPreview(themedHtml);
        const window = new BrowserWindow({
          show: false,
          width,
          height: INITIAL_VIEWPORT_HEIGHT,
          useContentSize: true,
          enableLargerThanScreen: true,
          paintWhenInitiallyHidden: true,
          backgroundColor: appearance === "light" ? "#f6f6f7" : "#0a0a0b",
          webPreferences: {
            partition: ARTIFACT_PARTITION,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            nodeIntegrationInSubFrames: false,
            nodeIntegrationInWorker: false,
            webSecurity: true,
            allowRunningInsecureContent: false,
            disableDialogs: true,
            webviewTag: false,
            spellcheck: false,
          },
        });
        const rawConsole: Array<{ level: string | number; text: string }> = [];
        let debuggerAttached = false;
        try {
          const contents = window.webContents;
          contents.on("console-message", (...args: unknown[]) => {
            const entry = extractConsoleEvent(args);
            if (entry) rawConsole.push(entry);
          });

          await withTimeout(
            window.loadURL("about:blank"),
            5_000,
            "HTML preview renderer init timed out.",
          );

          try {
            contents.debugger.attach("1.3");
            debuggerAttached = true;
            await withTimeout(
              contents.debugger.sendCommand("Emulation.setEmulatedMedia", {
                features: [{ name: "prefers-color-scheme", value: appearance }],
              }),
              3_000,
              "HTML preview media emulation timed out.",
            );
            await withTimeout(
              contents.debugger.sendCommand("Page.addScriptToEvaluateOnNewDocument", {
                source: "delete window.RTCPeerConnection; delete window.webkitRTCPeerConnection;",
              }),
              3_000,
              "HTML preview preload guard timed out.",
            );
          } catch (error) {
            options.logger.warn(
              `[visual-reply-preview] CDP setup skipped: ${error instanceof Error ? error.message : String(error)}`,
            );
          }

          await withTimeout(
            window.loadURL(mounted.url),
            PREVIEW_LOAD_TIMEOUT_MS,
            "HTML preview load timed out.",
          );
          await withTimeout(
            contents.executeJavaScript(SETTLE_SCRIPT, false),
            5_000,
            "HTML preview layout settle timed out.",
          ).catch(() => undefined);

          const measured = await withTimeout(
            contents.executeJavaScript(MEASURE_HEIGHT_SCRIPT, false),
            5_000,
            "HTML preview height measurement timed out.",
          );
          const rawHeight = typeof measured === "number" && Number.isFinite(measured) ? Math.ceil(measured) : 0;
          const contentHeight = Math.min(VISUAL_REPLY_MAX_HEIGHT, Math.max(0, rawHeight));
          const capturedHeight = Math.max(
            1,
            Math.min(contentHeight > 0 ? contentHeight : INITIAL_VIEWPORT_HEIGHT, VISUAL_REPLY_PREVIEW_MAX_CAPTURE_HEIGHT),
          );

          let screenshotPngBase64 = "";
          if (debuggerAttached) {
            try {
              const shot = (await withTimeout(
                contents.debugger.sendCommand("Page.captureScreenshot", {
                  format: "png",
                  captureBeyondViewport: true,
                  clip: { x: 0, y: 0, width, height: capturedHeight, scale: 1 },
                }),
                10_000,
                "HTML preview screenshot timed out.",
              )) as { data?: string };
              if (typeof shot?.data === "string" && shot.data.length > 0) {
                screenshotPngBase64 = shot.data;
              }
            } catch (error) {
              options.logger.warn(
                `[visual-reply-preview] CDP screenshot fallback: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
          if (!screenshotPngBase64) {
            window.setContentSize(width, capturedHeight);
            await new Promise((resolve) => setTimeout(resolve, 60));
            const image = await withTimeout(
              contents.capturePage({ x: 0, y: 0, width, height: capturedHeight }),
              10_000,
              "HTML preview capturePage timed out.",
            );
            screenshotPngBase64 = image.toPNG().toString("base64");
          }
          if (!screenshotPngBase64) {
            throw new Error("HTML preview produced an empty screenshot.");
          }

          return {
            width,
            appearance,
            contentHeight,
            capturedHeight,
            screenshotPngBase64,
            consoleMessages: formatVisualReplyConsoleMessages(rawConsole, {
              stripUrlPrefix: mounted.url,
            }),
          };
        } finally {
          if (debuggerAttached && !window.isDestroyed()) {
            try {
              window.webContents.debugger.detach();
            } catch {
              // Window already detaching.
            }
          }
          if (!window.isDestroyed()) window.destroy();
          mounted.release();
        }
      });
    },
  };
}
