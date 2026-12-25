/**
 * Theme share strings (specs/themes.md, "Theme share string"). Pure and offline: a share string is
 * `orvlet-theme-v1.` followed by the base64url of `{"v":1,"theme":<user theme>}`. Decoding checks the
 * prefix, the length cap, the base64url alphabet, the JSON, the envelope and then the same theme
 * validation as a theme file; nothing is fetched and nothing applies by itself.
 */
import { z } from "zod";
import { USER_THEME_MAX_BYTES, validateUserColorTheme, type UserColorTheme } from "./color-themes.js";

export const THEME_SHARE_PREFIX = "orvlet-theme-v1.";
export const THEME_SHARE_VERSION = 1;
/** Longest accepted share string (characters); well above a typical theme, below the 64 KiB file cap in base64. */
export const THEME_SHARE_MAX_CHARS = 48 * 1024;

const envelopeSchema = z.strictObject({ v: z.literal(THEME_SHARE_VERSION), theme: z.unknown() });

export type ThemeShareDecodeResult = { ok: true; theme: UserColorTheme } | { ok: false; error: string };

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array {
  const padded = text.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** Encodes a valid theme; an invalid or oversized theme is refused with a message. */
export function encodeThemeShareString(theme: UserColorTheme): { ok: true; text: string } | { ok: false; error: string } {
  const checked = validateUserColorTheme(theme);
  if (!checked.ok) return checked;
  const json = JSON.stringify({ v: THEME_SHARE_VERSION, theme: checked.theme });
  const bytes = new TextEncoder().encode(json);
  if (bytes.byteLength > USER_THEME_MAX_BYTES) return { ok: false, error: "The theme is too large to share." };
  const text = `${THEME_SHARE_PREFIX}${toBase64Url(bytes)}`;
  if (text.length > THEME_SHARE_MAX_CHARS) return { ok: false, error: "The theme is too large to share." };
  return { ok: true, text };
}

/** Decodes and validates a share string. Never throws. */
export function decodeThemeShareString(input: string): ThemeShareDecodeResult {
  const text = input.trim();
  if (text.length > THEME_SHARE_MAX_CHARS) {
    return { ok: false, error: "The share string is too long to be a theme." };
  }
  if (!text.startsWith(THEME_SHARE_PREFIX)) {
    return { ok: false, error: "This is not an Orvlet theme share string (it should start with orvlet-theme-v1.)." };
  }
  const body = text.slice(THEME_SHARE_PREFIX.length);
  if (body.length === 0 || !/^[A-Za-z0-9_-]+$/.test(body)) {
    return { ok: false, error: "The share string contains characters that are not allowed." };
  }
  let value: unknown;
  try {
    const bytes = fromBase64Url(body);
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { ok: false, error: "The share string is damaged and could not be read." };
  }
  const envelope = envelopeSchema.safeParse(value);
  if (!envelope.success) {
    return { ok: false, error: "The share string is from a different version or is not a theme." };
  }
  return validateUserColorTheme(envelope.data.theme);
}
