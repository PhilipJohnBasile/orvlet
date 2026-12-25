import {
  isValidShortcutBinding,
  parseOrvletShareLink,
  toTaskMenuTitle,
  type OpenAtLoginState,
  type PendingOrvletShareLink,
  type PlatformMemoryPressureLevel,
  type WindowTaskMenuSummary,
} from "@orvlet/shared";
import {
  isShortcutUrl,
  parseShortcutUrl,
  type ShortcutSearchRequest,
} from "@orvlet/shared/shortcuts-spotlight";

export const MAX_SAVE_BYTES = 16 * 1024 * 1024;
export const MAX_PRINT_HTML_BYTES = 16 * 1024 * 1024;
export const MAX_DISPLAY_LINK_LENGTH = 4096;
export const MAX_WINDOW_TITLE_BYTES = 512;
export const MAX_DROPPED_PATH_BYTES = 4096;
export const DROPPED_FILE_PATH_TTL_MS = 10_000;
export const MIN_DESKTOP_ZOOM_LEVEL = -3;
export const MAX_DESKTOP_ZOOM_LEVEL = 5;
export const HAPTIC_COOLDOWN_MS = 75;
const MAX_SHORTCUT_COMMANDS = 128;
const MAX_SHORTCUT_BINDINGS_PER_COMMAND = 8;
const MAX_TASK_MENU_ENTRIES = 10;
const MAX_TASK_ID_BYTES = 256;
const MAX_MENU_TASK_ID_BYTES = 512;
const MAX_NEW_LINK_PROMPT_CHARS = 8_000;
const MAX_SEARCH_QUERY_CHARS = 500;
const utf8Encoder = new TextEncoder();

export type NativeHapticPattern = "alignment" | "levelChange" | "generic";

export interface NativeMacMediaWindow {
  __orvletMacBridge?: unknown;
  matchMedia?: (query: string) => { matches: boolean };
}

export function isSafeSingleLineText(value: unknown, maxBytes: number): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value) return false;
  if (utf8Encoder.encode(trimmed).byteLength > maxBytes) return false;
  return !/[\x00-\x1f\x7f]/u.test(trimmed);
}

export function isSafeAbsolutePath(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("/") || value.includes("\\")) return false;
  if (utf8Encoder.encode(value).byteLength > MAX_DROPPED_PATH_BYTES) return false;
  // Reject ASCII control characters and dot traversal segments (matches Swift BridgeValue.isAbsolutePath).
  if (/[\x00-\x1f\x7f]/u.test(value)) return false;
  return !value.split("/").some((segment) => segment === "." || segment === "..");
}

export function parseDroppedFilePaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const valid: string[] = [];
  for (const item of raw) {
    if (isSafeAbsolutePath(item)) valid.push(item);
  }
  return valid;
}

export function normalizedBasename(filePath: string): string {
  const trimmed = filePath.endsWith("/") && filePath.length > 1 ? filePath.replace(/\/+$/u, "") : filePath;
  const slashIndex = trimmed.lastIndexOf("/");
  const base = slashIndex >= 0 ? trimmed.slice(slashIndex + 1) : trimmed;
  return base.normalize("NFC");
}

export function sanitizeWindowTitle(raw: string): string {
  // Strip control characters so Swift BridgeValue.isText(..., maxLength: 512) never rejects a title.
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/gu, "").trim();
  if (!cleaned) return "";
  if (utf8Encoder.encode(cleaned).byteLength <= MAX_WINDOW_TITLE_BYTES) return cleaned;
  let result = "";
  let bytes = 0;
  for (const ch of cleaned) {
    const chBytes = utf8Encoder.encode(ch).byteLength;
    if (bytes + chBytes > MAX_WINDOW_TITLE_BYTES) break;
    result += ch;
    bytes += chBytes;
  }
  return result.trim();
}

export function clampNativeZoomLevel(level: number): number {
  return Math.min(MAX_DESKTOP_ZOOM_LEVEL, Math.max(MIN_DESKTOP_ZOOM_LEVEL, level));
}

export function isMemoryPressureLevel(value: unknown): value is PlatformMemoryPressureLevel {
  return value === "warning" || value === "critical";
}

export function isNativeHapticPattern(value: unknown): value is NativeHapticPattern {
  return value === "alignment" || value === "levelChange" || value === "generic";
}

export function arrayBufferToBase64(data: ArrayBuffer): string {
  const bytes = new Uint8Array(data);
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer | null {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes.buffer;
  } catch {
    return null;
  }
}

export function sanitizeShortcutBindings(
  raw: Readonly<Record<string, readonly string[]>> | undefined,
): Record<string, string[]> {
  if (!raw || typeof raw !== "object") return {};
  const result: Record<string, string[]> = {};
  let count = 0;
  for (const [commandId, list] of Object.entries(raw)) {
    if (count >= MAX_SHORTCUT_COMMANDS) break;
    if (
      commandId.length === 0 ||
      commandId.length > 64 ||
      /[\x00-\x1f\x7f]/u.test(commandId) ||
      !Array.isArray(list)
    ) {
      continue;
    }
    if (list.length === 0) {
      // Explicit empty array unbinds the command's menu shortcut.
      result[commandId] = [];
      count += 1;
      continue;
    }
    const valid = list
      .filter((entry): entry is string => typeof entry === "string" && isValidShortcutBinding(entry))
      .slice(0, MAX_SHORTCUT_BINDINGS_PER_COMMAND);
    if (valid.length > 0) {
      result[commandId] = valid;
      count += 1;
    }
  }
  return result;
}

export function sanitizeTaskSessionId(sessionId: string | null): string | null {
  if (typeof sessionId !== "string") return null;
  const trimmed = sessionId.trim();
  if (!trimmed || trimmed !== sessionId) return null;
  if (utf8Encoder.encode(trimmed).byteLength > MAX_TASK_ID_BYTES) return null;
  if (/[\x00-\x1f\x7f]/u.test(trimmed)) return null;
  return trimmed;
}

function sanitizeTaskMenuSection(
  entries: readonly { taskId: string; title: string }[] | undefined,
): Array<{ taskId: string; title: string }> {
  if (!Array.isArray(entries)) return [];
  const sanitized: Array<{ taskId: string; title: string }> = [];
  for (const entry of entries) {
    if (sanitized.length >= MAX_TASK_MENU_ENTRIES) break;
    if (!entry || typeof entry.taskId !== "string" || typeof entry.title !== "string") continue;
    const taskId = entry.taskId.trim();
    if (!taskId || utf8Encoder.encode(taskId).byteLength > MAX_MENU_TASK_ID_BYTES || /[\x00-\x1f\x7f]/u.test(taskId)) {
      continue;
    }
    const cleanTitle = toTaskMenuTitle(entry.title.replace(/[\x00-\x1f\x7f]+/gu, " "), "Untitled task");
    sanitized.push({ taskId, title: cleanTitle });
  }
  return sanitized;
}

export function sanitizeWindowTaskMenuSummary(
  summary: WindowTaskMenuSummary,
): Pick<WindowTaskMenuSummary, "waiting" | "running" | "unread" | "recent"> {
  return {
    waiting: sanitizeTaskMenuSection(summary.waiting),
    running: sanitizeTaskMenuSection(summary.running),
    unread: sanitizeTaskMenuSection(summary.unread),
    recent: sanitizeTaskMenuSection(summary.recent),
  };
}

export function normalizeOpenAtLoginState(raw: unknown): OpenAtLoginState {
  if (typeof raw !== "object" || raw === null) {
    return { supported: false, openAtLogin: false, requiresApproval: false };
  }
  const candidate = raw as Partial<OpenAtLoginState>;
  return {
    supported: candidate.supported === true,
    openAtLogin: candidate.openAtLogin === true,
    requiresApproval: candidate.requiresApproval === true,
  };
}

export function parseShortcutSearchPayload(raw: unknown): ShortcutSearchRequest | null {
  if (typeof raw !== "object" || raw === null || !("query" in raw)) return null;
  const query = (raw as { query?: unknown }).query;
  if (typeof query !== "string" || query.length > MAX_SEARCH_QUERY_CHARS) return null;
  return { query };
}

export interface ParsedNativeLinksBatch {
  shareLinks: PendingOrvletShareLink[];
  searchQueries: ShortcutSearchRequest[];
  openTaskIds: string[];
}

export function parseNativePendingLinks(raw: unknown): ParsedNativeLinksBatch {
  const shareLinks: PendingOrvletShareLink[] = [];
  const searchQueries: ShortcutSearchRequest[] = [];
  const openTaskIds: string[] = [];
  if (!Array.isArray(raw)) return { shareLinks, searchQueries, openTaskIds };

  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const candidate = item as { id?: unknown; receivedAt?: unknown; url?: unknown };
    if (
      typeof candidate.id !== "string" ||
      candidate.id.length === 0 ||
      typeof candidate.receivedAt !== "number" ||
      !Number.isFinite(candidate.receivedAt) ||
      typeof candidate.url !== "string" ||
      candidate.url.length === 0
    ) {
      continue;
    }

    let parsedUrl: URL | null = null;
    try {
      parsedUrl = new URL(candidate.url);
    } catch {
      parsedUrl = null;
    }

    if (parsedUrl && isShortcutUrl(parsedUrl)) {
      const shortcut = parseShortcutUrl(candidate.url);
      if (!shortcut.ok) {
        shareLinks.push({
          id: candidate.id,
          receivedAt: candidate.receivedAt,
          url: candidate.url.slice(0, MAX_DISPLAY_LINK_LENGTH),
          result: { ok: false, error: shortcut.error },
        });
        continue;
      }
      if (shortcut.action.kind === "search") {
        searchQueries.push({ query: shortcut.action.query });
        continue;
      }
      if (shortcut.action.kind === "open-task") {
        openTaskIds.push(shortcut.action.taskId);
        continue;
      }
      if (shortcut.action.kind === "ask") {
        const notices = [
          `Requested from Shortcuts (${shortcut.action.mode} mode). Review before opening the draft; nothing is sent automatically.`,
        ];
        let prompt = shortcut.action.prompt;
        if (prompt.length > MAX_NEW_LINK_PROMPT_CHARS) {
          prompt = prompt.slice(0, MAX_NEW_LINK_PROMPT_CHARS);
          notices.push(`The prompt was cut to ${MAX_NEW_LINK_PROMPT_CHARS.toLocaleString("en-US")} characters.`);
        }
        shareLinks.push({
          id: candidate.id,
          receivedAt: candidate.receivedAt,
          url: candidate.url.slice(0, MAX_DISPLAY_LINK_LENGTH),
          result: {
            ok: true,
            link: {
              kind: "new",
              prompt,
              ...(shortcut.action.project.startsWith("/")
                ? { workspace: shortcut.action.project }
                : { repo: shortcut.action.project }),
              notices,
            },
          },
        });
        continue;
      }
      if (shortcut.action.kind === "new-task") {
        const notices = ["Requested from Shortcuts. Review before opening the draft; nothing is sent automatically."];
        const prompt = shortcut.action.prompt?.slice(0, MAX_NEW_LINK_PROMPT_CHARS);
        shareLinks.push({
          id: candidate.id,
          receivedAt: candidate.receivedAt,
          url: candidate.url.slice(0, MAX_DISPLAY_LINK_LENGTH),
          result: {
            ok: true,
            link: {
              kind: "new",
              repo: shortcut.action.origin,
              ...(prompt ? { prompt } : {}),
              notices,
            },
          },
        });
        continue;
      }
    }

    shareLinks.push({
      id: candidate.id,
      receivedAt: candidate.receivedAt,
      url: candidate.url.slice(0, MAX_DISPLAY_LINK_LENGTH),
      result: parseOrvletShareLink(candidate.url),
    });
  }

  return { shareLinks, searchQueries, openTaskIds };
}

export function createHapticGate(options: {
  source: NativeMacMediaWindow | undefined;
  documentRoot: HTMLElement | undefined;
  now: () => number;
  cooldownMs?: number;
}) {
  const cooldownMs = options.cooldownMs ?? HAPTIC_COOLDOWN_MS;
  let enabled = true;
  let lastFiredAt = -Infinity;

  const isReducedMotion = (): boolean => {
    if (options.source?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true) {
      return true;
    }
    if (options.documentRoot?.getAttribute?.("data-reduce-motion") === "reduce") {
      return true;
    }
    return false;
  };

  const isWindowFocused = (): boolean => {
    const ownerDoc = options.documentRoot?.ownerDocument;
    if (ownerDoc && typeof ownerDoc.hasFocus === "function") {
      return ownerDoc.hasFocus();
    }
    if (typeof document !== "undefined" && typeof document.hasFocus === "function") {
      return document.hasFocus();
    }
    return true;
  };

  return {
    setEnabled(next: boolean): void {
      enabled = next;
    },
    tryAcquire(): boolean {
      if (!enabled || isReducedMotion() || !isWindowFocused()) return false;
      const current = options.now();
      if (current - lastFiredAt < cooldownMs) return false;
      lastFiredAt = current;
      return true;
    },
  };
}

export function extractPrintablePresentationPayload(
  documentRoot: HTMLElement | undefined,
): { html?: string; pageWidth?: number; pageHeight?: number } {
  const doc = documentRoot?.ownerDocument ?? (typeof document === "undefined" ? undefined : document);
  if (!doc || typeof doc.querySelector !== "function") return {};
  const host = doc.querySelector("[data-orvlet-pptx-print-host]");
  if (!host || typeof host.cloneNode !== "function") return {};

  const clone = host.cloneNode(true) as HTMLElement;
  const sourceCanvases = typeof host.querySelectorAll === "function" ? [...host.querySelectorAll("canvas")] : [];
  const clonedCanvases = typeof clone.querySelectorAll === "function" ? [...clone.querySelectorAll("canvas")] : [];
  for (let index = 0; index < Math.min(sourceCanvases.length, clonedCanvases.length); index += 1) {
    const srcCanvas = sourceCanvases[index] as HTMLCanvasElement;
    const dstCanvas = clonedCanvases[index] as HTMLCanvasElement;
    try {
      const dataUrl = srcCanvas.toDataURL("image/png");
      const img = doc.createElement("img");
      img.src = dataUrl;
      img.setAttribute("style", dstCanvas.getAttribute("style") ?? "");
      if (srcCanvas.width) img.width = srcCanvas.width;
      if (srcCanvas.height) img.height = srcCanvas.height;
      dstCanvas.replaceWith(img);
    } catch {
      // Leave canvas untouched if tainted or unsupported in test DOM.
    }
  }

  const styleText = doc.querySelector("style[data-orvlet-pptx-print-style]")?.textContent ?? "";
  const pageMatch = styleText.match(/@page\s*\{\s*size:\s*([0-9.]+)px\s+([0-9.]+)px/u);
  const pageWidth = pageMatch ? Number(pageMatch[1]) : undefined;
  const pageHeight = pageMatch ? Number(pageMatch[2]) : undefined;
  const sizeCss =
    pageWidth && pageHeight && Number.isFinite(pageWidth) && Number.isFinite(pageHeight)
      ? `[data-orvlet-pptx-print-page]{width:${pageWidth}px;height:${pageHeight}px;position:relative;overflow:hidden;break-after:page;page-break-after:always;}`
      : `[data-orvlet-pptx-print-page]{position:relative;overflow:hidden;break-after:page;page-break-after:always;}`;

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#fff;}[data-orvlet-pptx-print-host]{position:static!important;transform:none!important;}${sizeCss}[data-orvlet-pptx-print-page]:last-child{break-after:auto;page-break-after:auto;}</style></head><body>${clone.outerHTML}</body></html>`;
  if (utf8Encoder.encode(html).byteLength > MAX_PRINT_HTML_BYTES || html.includes("\0")) return {};
  return {
    html,
    ...(pageWidth && Number.isFinite(pageWidth) ? { pageWidth } : {}),
    ...(pageHeight && Number.isFinite(pageHeight) ? { pageHeight } : {}),
  };
}
