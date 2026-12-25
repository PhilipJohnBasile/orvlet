// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure Electron-free core for contextual native Print dialog (`PlatformChannels.PrintDocument`,
// specs/macos-native-preview-and-ui-diet.md). Keeps Cmd+P bound to Quick Open File.
import type { PrintDocumentRequest, PrintDocumentResult } from "@orvlet/shared";

/** Maximum print-only HTML payload accepted over IPC (10 MiB). */
export const MAX_PRINT_DOCUMENT_HTML_BYTES = 10 * 1024 * 1024;
/** Maximum time to wait for a hidden print host window to finish loading print HTML. */
export const PRINT_DOCUMENT_LOAD_TIMEOUT_MS = 15_000;
/** Strict offline CSP applied to print-only documents (no scripts, no network, no frames). */
export const PRINT_DOCUMENT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;";

const MAX_PRINT_TITLE_CHARS = 200;

export interface PrintableWebContents {
  readonly id: number;
  isDestroyed(): boolean;
  print(
    options: { silent: boolean; printBackground: boolean },
    callback: (success: boolean, failureReason: string) => void,
  ): void;
}

export interface HiddenPrintWindow {
  readonly webContents: PrintableWebContents;
  isDestroyed(): boolean;
  loadURL(url: string): Promise<void>;
  destroy(): void;
}

export interface PrintDocumentHandlerDeps {
  logger: { warn: (...args: unknown[]) => void };
  createPrintWindow: (title: string) => HiddenPrintWindow;
  loadTimeoutMs?: number;
}

function escapeHtmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Strips control characters and bounds the print job title. */
export function sanitizePrintDocumentTitle(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let cleaned = "";
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f) cleaned += ch;
  }
  return cleaned.trim().slice(0, MAX_PRINT_TITLE_CHARS);
}

/**
 * Strips `<script>` elements defensively and enforces a strict offline CSP meta tag
 * so hidden print hosts cannot execute JavaScript or make network requests.
 */
export function prepareCspSafePrintHtml(rawHtml: string, title?: string): string {
  const withoutScripts = rawHtml
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, "")
    .replace(/<script\b[^>]*\/?>/giu, "")
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/giu, "");
  const safeTitle = sanitizePrintDocumentTitle(title);
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${PRINT_DOCUMENT_CSP}">`;
  const titleTag = safeTitle ? `<title>${escapeHtmlText(safeTitle)}</title>` : "";

  if (/<head\b[^>]*>/iu.test(withoutScripts)) {
    const injected = /<title\b[^>]*>/iu.test(withoutScripts) ? cspMeta : `${cspMeta}${titleTag}`;
    return withoutScripts.replace(/<head\b[^>]*>/iu, (match) => `${match}${injected}`);
  }
  if (/<html\b[^>]*>/iu.test(withoutScripts)) {
    return withoutScripts.replace(
      /<html\b[^>]*>/iu,
      (match) => `${match}<head><meta charset="utf-8">${cspMeta}${titleTag}</head>`,
    );
  }
  return `<!DOCTYPE html><html><head><meta charset="utf-8">${cspMeta}${titleTag}</head><body>${withoutScripts}</body></html>`;
}

/** Maps Electron's `webContents.print` callback arguments into a `PrintDocumentResult`. */
export function normalizePrintCallbackOutcome(
  success: boolean,
  failureReason: string,
): PrintDocumentResult {
  if (success) return { success: true };
  const reason = (failureReason || "").trim();
  if (/cancel/iu.test(reason)) {
    return { success: false, cancelled: true };
  }
  return { success: false, error: reason || "print_failed" };
}

function invokeNativePrint(target: PrintableWebContents): Promise<PrintDocumentResult> {
  if (target.isDestroyed()) {
    return Promise.resolve({ success: false, error: "window_destroyed" });
  }
  return new Promise<PrintDocumentResult>((resolve) => {
    try {
      target.print({ silent: false, printBackground: true }, (success, failureReason) => {
        resolve(normalizePrintCallbackOutcome(success, failureReason));
      });
    } catch (error) {
      resolve({
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

function parsePrintDocumentRequest(
  raw: unknown,
): { ok: true; request: PrintDocumentRequest } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, request: {} };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "invalid_print_request" };
  }
  const record = raw as Record<string, unknown>;
  const title = record.title === undefined ? undefined : sanitizePrintDocumentTitle(record.title);
  if (record.html === undefined) {
    return { ok: true, request: { ...(title ? { title } : {}) } };
  }
  if (typeof record.html !== "string" || record.html.trim().length === 0) {
    return { ok: false, error: "invalid_print_html" };
  }
  if (Buffer.byteLength(record.html, "utf8") > MAX_PRINT_DOCUMENT_HTML_BYTES) {
    return { ok: false, error: "print_html_too_large" };
  }
  return {
    ok: true,
    request: {
      ...(title ? { title } : {}),
      html: record.html,
    },
  };
}

/** Creates the testable handler for `PlatformChannels.PrintDocument`. */
export function createDesktopPrintDocumentHandler(deps: PrintDocumentHandlerDeps) {
  const inFlightSenderIds = new Set<number>();
  const loadTimeoutMs = deps.loadTimeoutMs ?? PRINT_DOCUMENT_LOAD_TIMEOUT_MS;

  return async (
    sender: PrintableWebContents,
    rawRequest?: unknown,
  ): Promise<PrintDocumentResult> => {
    if (sender.isDestroyed()) {
      return { success: false, error: "window_destroyed" };
    }
    const parsed = parsePrintDocumentRequest(rawRequest);
    if (!parsed.ok) {
      return { success: false, error: parsed.error };
    }
    const senderId = sender.id;
    if (inFlightSenderIds.has(senderId)) {
      return { success: false, error: "print_in_progress" };
    }
    inFlightSenderIds.add(senderId);

    let printHost: HiddenPrintWindow | null = null;
    try {
      const { html, title } = parsed.request;
      if (!html) {
        return await invokeNativePrint(sender);
      }

      const safeHtml = prepareCspSafePrintHtml(html, title);
      const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(safeHtml)}`;
      printHost = deps.createPrintWindow(title || "Print");

      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          printHost.loadURL(dataUrl),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("print_load_timeout")), loadTimeoutMs);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }

      if (printHost.isDestroyed() || sender.isDestroyed()) {
        return { success: false, error: "window_destroyed" };
      }
      return await invokeNativePrint(printHost.webContents);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.logger.warn(`[print-document] native print failed error=${message}`);
      return {
        success: false,
        error: message === "print_load_timeout" ? "print_load_timeout" : "print_failed",
      };
    } finally {
      if (printHost && !printHost.isDestroyed()) {
        try {
          printHost.destroy();
        } catch {
          // Ignore teardown errors on an already closing hidden host.
        }
      }
      inFlightSenderIds.delete(senderId);
    }
  };
}
