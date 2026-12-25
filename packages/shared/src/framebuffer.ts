/**
 * VNC framebuffer preview (specs/vnc-framebuffer-preview.md): the contracts between the renderer
 * and Main, request validation and the key-to-keysym table. No Node imports.
 */

export const FRAMEBUFFER_DEFAULT_PORT = 5900;
export const FRAMEBUFFER_MAX_SESSIONS = 8;
export const FRAMEBUFFER_MAX_DIMENSION = 4096;
/** At most 4096 × 2304 pixels (about 38 MB of RGBA) per desktop. */
export const FRAMEBUFFER_MAX_AREA = 4096 * 2304;
/** DesktopSize changes accepted within FRAMEBUFFER_RESIZE_WINDOW_MS. */
export const FRAMEBUFFER_MAX_RESIZES = 5;
export const FRAMEBUFFER_RESIZE_WINDOW_MS = 10_000;

export interface FramebufferConnectRequest {
  host: string;
  port: number;
  /** Used for VNC Authentication only; never stored. */
  password?: string;
}

export type FramebufferErrorCode =
  | "invalid_request"
  | "connect_failed"
  | "timeout"
  | "password_required"
  | "auth_failed"
  | "unsupported_security"
  | "protocol_error"
  | "too_many_sessions"
  | "not_supported";

export type FramebufferConnectResult =
  | { ok: true; sessionId: string; width: number; height: number; name: string }
  | { ok: false; code: FramebufferErrorCode; message: string };

export interface FramebufferRect {
  x: number;
  y: number;
  width: number;
  height: number;
  /** RGBA bytes of the region, row-major, alpha 255. */
  data: Uint8Array;
}

/** The viewer handled frame `seq` of a session; only the latest frame's ack lets the next one go. */
export interface FramebufferAckInput {
  sessionId: string;
  seq: number;
}

export type FramebufferEvent =
  | { sessionId: string; kind: "rects"; seq: number; rects: FramebufferRect[] }
  | { sessionId: string; kind: "resize"; width: number; height: number }
  | { sessionId: string; kind: "closed"; reason: string };

export interface FramebufferPointerInput {
  sessionId: string;
  x: number;
  y: number;
  /** RFB button mask: left 1, middle 2, right 4, wheel up 8, wheel down 16. */
  buttons: number;
}

export interface FramebufferKeyInput {
  sessionId: string;
  keysym: number;
  down: boolean;
}

const HOST_NAME = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?)*\.?$/u;
const IPV4 = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/u;
const BRACKETED_IPV6 = /^\[[0-9A-Fa-f:.]{2,45}\]$/u;

/** The host to pass to `net.connect`: a DNS name, IPv4, or IPv6 without brackets. Null when invalid. */
export function normalizeFramebufferHost(value: string): string | null {
  const host = value.trim();
  if (IPV4.test(host)) return host;
  if (BRACKETED_IPV6.test(host)) return host.slice(1, -1);
  if (HOST_NAME.test(host)) return host.replace(/\.$/u, "");
  return null;
}

export function validateFramebufferConnectRequest(
  value: unknown,
): { ok: true; request: FramebufferConnectRequest & { host: string } } | { ok: false; message: string } {
  if (typeof value !== "object" || value === null) return { ok: false, message: "Invalid request." };
  const record = value as Record<string, unknown>;
  const host = typeof record.host === "string" ? normalizeFramebufferHost(record.host) : null;
  if (!host) return { ok: false, message: "Enter a host name or an IP address (IPv6 in brackets)." };
  const port = record.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) {
    return { ok: false, message: "The port must be a number from 1 to 65535." };
  }
  if (record.password !== undefined && (typeof record.password !== "string" || record.password.length > 256)) {
    return { ok: false, message: "Invalid password." };
  }
  return {
    ok: true,
    request: { host, port, ...(typeof record.password === "string" && record.password.length > 0 ? { password: record.password } : {}) },
  };
}

export function isFramebufferPointerInput(value: unknown): value is FramebufferPointerInput {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  const coordinate = (item: unknown) => typeof item === "number" && Number.isInteger(item) && item >= 0 && item < FRAMEBUFFER_MAX_DIMENSION;
  return (
    typeof record.sessionId === "string" &&
    coordinate(record.x) &&
    coordinate(record.y) &&
    typeof record.buttons === "number" &&
    Number.isInteger(record.buttons) &&
    record.buttons >= 0 &&
    record.buttons <= 0xff
  );
}

export function isFramebufferKeyInput(value: unknown): value is FramebufferKeyInput {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.sessionId === "string" &&
    typeof record.keysym === "number" &&
    Number.isInteger(record.keysym) &&
    record.keysym > 0 &&
    record.keysym <= 0x1_10ffff &&
    typeof record.down === "boolean"
  );
}

const NAMED_KEYSYMS: Readonly<Record<string, number>> = {
  Backspace: 0xff08,
  Tab: 0xff09,
  Enter: 0xff0d,
  Escape: 0xff1b,
  Delete: 0xffff,
  Home: 0xff50,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
  PageUp: 0xff55,
  PageDown: 0xff56,
  End: 0xff57,
  Insert: 0xff63,
  F1: 0xffbe,
  F2: 0xffbf,
  F3: 0xffc0,
  F4: 0xffc1,
  F5: 0xffc2,
  F6: 0xffc3,
  F7: 0xffc4,
  F8: 0xffc5,
  F9: 0xffc6,
  F10: 0xffc7,
  F11: 0xffc8,
  F12: 0xffc9,
  Shift: 0xffe1,
  Control: 0xffe3,
  CapsLock: 0xffe5,
  Meta: 0xffe7,
  Alt: 0xffe9,
};

/**
 * The X11 keysym of a DOM `KeyboardEvent.key` (and `code` to tell right-hand modifiers apart).
 * Null for keys with no keysym here (dead keys, IME composition, media keys).
 */
export function keysymForKey(key: string, code?: string): number | null {
  const named = NAMED_KEYSYMS[key];
  if (named !== undefined) {
    if (code?.endsWith("Right")) {
      if (key === "Shift") return 0xffe2;
      if (key === "Control") return 0xffe4;
      if (key === "Meta") return 0xffe8;
      if (key === "Alt") return 0xffea;
    }
    return named;
  }
  const chars = Array.from(key);
  if (chars.length !== 1) return null;
  const codePoint = chars[0]!.codePointAt(0)!;
  if (codePoint < 0x20 || codePoint === 0x7f) return null;
  if (codePoint <= 0xff) return codePoint;
  return 0x0100_0000 + codePoint;
}
